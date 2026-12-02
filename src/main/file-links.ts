// ============================================================
// File links — the paths a chat shows (in answers and tool cards):
// which exist, a text preview of one, opening one (with the system's
// default app, or the editor picked in Settings › General) and showing
// it in its folder. Always inside the chat's workspace, and never in
// need of an ECA server: a sleeping workspace's chat links work too.
// ============================================================

import { spawn } from 'child_process';
import { shell } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { FLATPAK_SPAWN, hostSpawnAvailable, isFlatpak, sanitizeEnvForHost } from './flatpak';
import type { OpenFilesWith, Preferences } from './preferences-store';
import { VALID_OPEN_FILES_WITH } from './preferences-store';
import type { IpcMessage } from './protocol';
import { isWithinRoots } from './security/path-scope';
import { resolveShellEnv } from './shell-env';

/** Biggest file the side panel previews. */
export const PREVIEW_MAX_BYTES = 2 * 1_048_576;
/** Paths checked per `editor/statPaths` request. */
export const STAT_MAX_PATHS = 200;

/** Editors with a known "open at line" command line (`openFilesWith`); `custom` is the user's own. */
export const EDITOR_PRESETS = {
    vscode: 'code -g {file}:{line}',
    cursor: 'cursor -g {file}:{line}',
    zed: 'zed {file}:{line}',
} as const;

type SendFn = (type: string, data: unknown) => void;

export interface FileRouteContext {
    sendToRenderer: SendFn;
    /** The chat's workspace folders, as filesystem paths. */
    roots: string[];
    preferences: () => Preferences | undefined;
}

/**
 * The absolute path `p` names inside the workspace — `p` absolute,
 * relative to the (first) workspace folder, or a file:// URL — or null
 * when it names nothing inside it.
 */
export function resolveInWorkspace(p: unknown, roots: string[]): string | null {
    if (typeof p !== 'string' || !p.trim() || roots.length === 0) return null;
    let candidate = p.trim();
    if (candidate.startsWith('file:')) {
        try { candidate = fileURLToPath(candidate); } catch { return null; }
    }
    const abs = path.isAbsolute(candidate) ? path.normalize(candidate) : path.resolve(roots[0], candidate);
    return isWithinRoots(abs, roots) ? abs : null;
}

/** For each path, its absolute path when it is a file of the workspace, else null. */
export async function statPaths(paths: unknown, roots: string[]): Promise<Array<string | null>> {
    const list = Array.isArray(paths) ? paths.slice(0, STAT_MAX_PATHS) : [];
    return Promise.all(list.map(async (p) => {
        const abs = resolveInWorkspace(p, roots);
        if (!abs) return null;
        try {
            return (await fs.promises.stat(abs)).isFile() ? abs : null;
        } catch {
            return null;
        }
    }));
}

export type PreviewError = 'outside' | 'missing' | 'not-a-file' | 'too-large' | 'binary' | 'unreadable';

export interface PreviewResult {
    path?: string;
    content?: string;
    size?: number;
    error?: PreviewError;
}

/** A workspace text file's content, for the side panel's file view. */
export async function readForPreview(p: unknown, roots: string[]): Promise<PreviewResult> {
    const abs = resolveInWorkspace(p, roots);
    if (!abs) return { error: 'outside' };
    let stat: fs.Stats;
    try {
        stat = await fs.promises.stat(abs);
    } catch {
        return { path: abs, error: 'missing' };
    }
    if (!stat.isFile()) return { path: abs, error: 'not-a-file' };
    if (stat.size > PREVIEW_MAX_BYTES) return { path: abs, size: stat.size, error: 'too-large' };
    let buf: Buffer;
    try {
        buf = await fs.promises.readFile(abs);
    } catch {
        return { path: abs, size: stat.size, error: 'unreadable' };
    }
    // A NUL byte early on: not text.
    if (buf.subarray(0, 8192).includes(0)) return { path: abs, size: stat.size, error: 'binary' };
    return { path: abs, size: stat.size, content: buf.toString('utf8') };
}

/** Words of a command line; "double" or 'single' quotes keep spaces. */
export function splitCommand(command: string): string[] {
    const words: string[] = [];
    let word = '';
    let quote: '"' | "'" | null = null;
    let started = false;
    for (const ch of command) {
        if (quote) {
            if (ch === quote) quote = null;
            else word += ch;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
            started = true;
        } else if (/\s/.test(ch)) {
            if (started || word) words.push(word);
            word = '';
            started = false;
        } else {
            word += ch;
        }
    }
    if (started || word) words.push(word);
    return words;
}

/**
 * The argv to open `file` at `line` with an editor command line such as
 * "code -g {file}:{line}"; the file goes last when the command doesn't
 * place it.
 */
export function editorArgv(template: string, file: string, line?: number, column?: number): string[] {
    const words = splitCommand(template);
    const hasFile = words.some((w) => w.includes('{file}'));
    const argv = words.map((w) => w
        .replace(/\{file\}/g, file)
        .replace(/\{line\}/g, String(line && line > 0 ? line : 1))
        .replace(/\{column\}/g, String(column && column > 0 ? column : 1)));
    return hasFile ? argv : [...argv, file];
}

/** cmd.exe quoting for one argument (as cross-spawn does). */
function quoteForCmd(arg: string): string {
    if (arg && !/[\s"&|<>^%]/.test(arg)) return arg;
    return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/** Start a program on its own (not tied to the app); null once started, else why not. */
async function spawnDetached(argv: string[], prefs: Preferences | undefined): Promise<string | null> {
    const [cmd, ...args] = argv;
    if (!cmd) return 'No command to run';
    const shellEnv = await resolveShellEnv({
        enabled: prefs?.resolveShellEnv !== false,
        timeoutMs: prefs?.shellEnvResolutionTimeoutMs,
    });
    const env = { ...process.env, ...shellEnv };
    const onHost = isFlatpak() && await hostSpawnAvailable();
    return new Promise((resolve) => {
        let child: ReturnType<typeof spawn>;
        try {
            if (onHost) {
                child = spawn(FLATPAK_SPAWN, ['--host', cmd, ...args], { detached: true, stdio: 'ignore', env: sanitizeEnvForHost(env) });
            } else if (process.platform === 'win32') {
                // Editors' CLIs are .cmd scripts there (code.cmd): through cmd.exe.
                child = spawn('cmd.exe', ['/d', '/s', '/c', [cmd, ...args].map(quoteForCmd).join(' ')], {
                    detached: true, stdio: 'ignore', env, windowsHide: true, windowsVerbatimArguments: true,
                });
            } else {
                child = spawn(cmd, args, { detached: true, stdio: 'ignore', env });
            }
        } catch (err) {
            resolve((err as Error)?.message || `Couldn't run ${cmd}`);
            return;
        }
        child.once('spawn', () => {
            child.unref();
            resolve(null);
        });
        child.once('error', (err: NodeJS.ErrnoException) => {
            resolve(err.code === 'ENOENT' ? `${cmd} isn’t installed (or isn’t on the PATH)` : err.message);
        });
    });
}

/**
 * Open a workspace file: with the editor picked in Settings › General
 * (at `line`), else the system's default app. Null when it opened, else
 * why it didn't.
 */
export async function openWorkspaceFile(abs: string, line: number | undefined, prefs: Preferences | undefined): Promise<string | null> {
    const how = prefs?.openFilesWith ?? 'system';
    const template = how === 'custom'
        ? prefs?.openFilesCommand?.trim()
        : how === 'system' ? undefined : EDITOR_PRESETS[how];
    if (!template) {
        const error = await shell.openPath(abs);
        return error || null;
    }
    return spawnDetached(editorArgv(template, abs, line), prefs);
}

function positiveInt(v: unknown): number | undefined {
    const n = typeof v === 'number' ? v : Number.NaN;
    return Number.isInteger(n) && n > 0 ? n : undefined;
}

/**
 * Handles the file messages of the chat (`editor/statPaths`,
 * `editor/readFile`, `editor/openFile`, `editor/revealFile`); false for
 * any other message.
 */
export function dispatchFileRoute(ctx: FileRouteContext, message: IpcMessage): boolean {
    const data = (message.data ?? {}) as Record<string, unknown>;
    switch (message.type) {
        case 'editor/statPaths':
            void statPaths(data.paths, ctx.roots).then((paths) => {
                ctx.sendToRenderer('editor/statPaths', { requestId: data.requestId, paths });
            });
            return true;
        case 'editor/readFile':
            void readForPreview(data.path, ctx.roots).then((result) => {
                ctx.sendToRenderer('editor/readFile', { requestId: data.requestId, ...result });
            });
            return true;
        case 'editor/openFile': {
            const abs = resolveInWorkspace(data.path, ctx.roots);
            if (!abs) {
                console.warn('[FileLinks] openFile refused — not in the workspace:', data.path);
                ctx.sendToRenderer('editor/openFileFailed', { path: data.path, reason: 'outside' });
                return true;
            }
            // "Open in ▾" picks an app for this once ("custom" is the
            // command saved in Settings, never one the message carries).
            const prefs = ctx.preferences();
            const once = typeof data.with === 'string'
                && (VALID_OPEN_FILES_WITH as readonly string[]).includes(data.with)
                ? data.with as OpenFilesWith : undefined;
            const effective: Preferences | undefined = once ? { ...(prefs ?? { schemaVersion: 1 }), openFilesWith: once } : prefs;
            void openWorkspaceFile(abs, positiveInt(data.line), effective).then((error) => {
                if (error) ctx.sendToRenderer('editor/openFileFailed', { path: abs, reason: 'failed', message: error });
            });
            return true;
        }
        case 'editor/revealFile': {
            const abs = resolveInWorkspace(data.path, ctx.roots);
            if (abs) shell.showItemInFolder(abs);
            else ctx.sendToRenderer('editor/openFileFailed', { path: data.path, reason: 'outside' });
            return true;
        }
        default:
            return false;
    }
}
