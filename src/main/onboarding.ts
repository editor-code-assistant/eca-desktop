// ============================================================
// Onboarding — a bootstrap ECA server for the first-run setup
// ============================================================
//
// The first-run walkthrough (renderer: shell/onboarding.ts) sets ECA up
// before any workspace exists: it downloads / checks the server binary,
// then lists providers and runs their login flows — both need a running
// server. This module owns that short-lived server: started in an empty
// folder under the app's data dir (nothing to index), never shown in the
// sidebar, stopped when the walkthrough ends or the app quits. Provider
// logins are global, so they carry over to every workspace.
//
// It also suggests a first workspace: git repositories found in the
// usual code folders of the home directory.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { ipcMain } from 'electron';
import { getDataDir } from './constants';
import * as editorActions from './editor-actions';
import { getLogStore } from './log-store';
import type { PreferencesStore } from './preferences-store';
import type { ProvidersRequestParams, ProvidersResult } from './protocol';
import * as rpc from './rpc';
import type { StartupProgress } from './server';
import { EcaServer, EcaServerStatus } from './server';
import { workspaceDisplayPath } from './session-store';

export interface OnboardingStatus {
    /** `idle` until started; then the server's status, lower-cased. */
    status: 'idle' | 'starting' | 'initializing' | 'running' | 'failed' | 'stopped';
    progress: StartupProgress | null;
    version: string | null;
    error: string | null;
    /** Path of a user-provided binary, when one is set. */
    customBinary: string | null;
}

export interface FolderSuggestion {
    uri: string;
    name: string;
    /** Human-friendly path (`~/dev/eca`). */
    path: string;
    /** What it looks like, e.g. "git · TypeScript". */
    note: string;
    /** Last git activity (ms), most recent first. */
    lastUsed: number;
}

type RequestType = typeof rpc.providersList;

const ONBOARDING_LOG_SESSION = 'onboarding';

/**
 * The setup server only lists providers and logs into them: it doesn't
 * start MCP servers (processes, OAuth browser windows) nor run the user's
 * shell hooks. Sent as `initializationOptions`, so an explicit choice in
 * the user's config still wins.
 */
export const ONBOARDING_INIT_OPTIONS = {
    modules: {
        'eca/mcp': { enabled: false },
        'eca/hooks': { enabled: false },
    },
};

export class OnboardingServer {
    private server: EcaServer | null = null;

    constructor(
        private readonly mainWindow: BrowserWindow,
        private readonly preferencesStore: PreferencesStore,
        /** Factory seam for tests. */
        private readonly createServer: () => EcaServer = () => new EcaServer(preferencesStore),
    ) {}

    getStatus(): OnboardingStatus {
        const s = this.server;
        const customBinary = this.preferencesStore.get().serverBinaryPath?.trim() || null;
        if (!s) return { status: 'idle', progress: null, version: null, error: null, customBinary };
        const status = ({
            [EcaServerStatus.Stopped]: 'stopped',
            [EcaServerStatus.Starting]: 'starting',
            [EcaServerStatus.Initializing]: 'initializing',
            [EcaServerStatus.Running]: 'running',
            [EcaServerStatus.Failed]: 'failed',
        } as const)[s.status];
        return {
            status,
            progress: s.getStartupProgress(),
            version: s.serverVersion,
            error: s.status === EcaServerStatus.Failed ? (s.lastError ?? 'The ECA server stopped.') : null,
            customBinary,
        };
    }

    private send(channel: string, data: unknown): void {
        if (!this.mainWindow.isDestroyed()) this.mainWindow.webContents.send(channel, data);
    }

    private emitStatus(): void {
        this.send('onboarding-status', this.getStatus());
    }

    /** Start (or restart, e.g. after picking a custom binary) the bootstrap server. */
    async start(): Promise<OnboardingStatus> {
        await this.stop();
        const dir = path.join(getDataDir(), 'onboarding');
        fs.mkdirSync(dir, { recursive: true });

        const server = this.createServer();
        this.server = server;
        server.initializationOptions = ONBOARDING_INIT_OPTIONS;
        const logStore = getLogStore();
        server.onLog = (msg) => logStore.append({ sessionId: ONBOARDING_LOG_SESSION, source: 'server', text: msg });
        server.onStatusChanged = () => {
            if (this.server === server) this.emitStatus();
        };
        server.onProgress = () => {
            if (this.server === server) this.emitStatus();
        };
        server.onConnectionReady = (conn) => {
            // Init progress drives Initializing → Running (see EcaServer).
            conn.onNotification(rpc.progress, (params) => server.recordInitProgress(params));
            // Logins finishing in the browser (device code, OAuth) land here.
            conn.onNotification(rpc.providersUpdated, (params) => {
                if (this.server === server) this.send('onboarding-providers', params);
            });
        };
        this.emitStatus();
        try {
            await server.start([{ name: 'ECA setup', uri: pathToFileURL(dir).href }]);
        } catch (err) {
            console.error('[Onboarding] Bootstrap server failed to start:', err);
        }
        return this.getStatus();
    }

    async stop(): Promise<void> {
        const s = this.server;
        this.server = null;
        if (!s) return;
        try {
            await s.stop();
        } catch (err) {
            console.error('[Onboarding] Error stopping the bootstrap server:', err);
        }
        this.emitStatus();
    }

    /** Send a providers request to the bootstrap server; errors come back as `{ error }`. */
    async request(type: RequestType, params: ProvidersRequestParams): Promise<ProvidersResult> {
        const server = this.server;
        const conn = server?.connection;
        if (!server || !conn || server.status !== EcaServerStatus.Running) {
            return { error: { code: 'not_running', message: 'The ECA server is not running yet.' } };
        }
        try {
            return await conn.sendRequest(type, params);
        } catch (err) {
            return { error: { code: 'rpc_error', message: (err as Error)?.message || 'Request failed' } };
        }
    }

    registerIpc(): void {
        const trusted = (event: IpcMainInvokeEvent): boolean =>
            !this.mainWindow.isDestroyed() && event.sender.id === this.mainWindow.webContents.id;
        const handle = (channel: string, fn: (data: Record<string, unknown>) => unknown): void => {
            ipcMain.handle(channel, (event, data: unknown) => {
                if (!trusted(event)) return { error: { code: 'untrusted', message: 'Rejected' } };
                return fn(data && typeof data === 'object' ? data as Record<string, unknown> : {});
            });
        };
        const providerOf = (data: Record<string, unknown>): string | null =>
            typeof data.provider === 'string' && data.provider ? data.provider : null;
        const badRequest = { error: { code: 'bad_request', message: 'Missing provider' } };

        handle('onboarding:start', () => this.start());
        handle('onboarding:stop', () => this.stop());
        handle('onboarding:status', () => this.getStatus());
        handle('onboarding:providers', () => this.request(rpc.providersList, {}));
        handle('onboarding:login', (data) => {
            const provider = providerOf(data);
            if (!provider) return badRequest;
            return this.request(rpc.providersLogin, {
                provider,
                ...(typeof data.method === 'string' && data.method ? { method: data.method } : {}),
            });
        });
        handle('onboarding:login-input', (data) => {
            const provider = providerOf(data);
            if (!provider || !data.data || typeof data.data !== 'object') return badRequest;
            return this.request(rpc.providersLoginInput, { provider, data: data.data });
        });
        handle('onboarding:open-url', (data) => {
            if (typeof data.url === 'string') editorActions.openUrl({ url: data.url });
        });
        handle('onboarding:suggest-folders', () => findGitRepos(os.homedir()));

        // A reloaded page has lost the walkthrough: don't leave its server behind.
        this.mainWindow.webContents.on('did-finish-load', () => {
            void this.stop();
        });
    }
}

// ── First-workspace suggestions ──

/** Where people usually keep their code, relative to the home directory. */
const CODE_DIRS = [
    'dev', 'Dev', 'code', 'Code', 'src', 'projects', 'Projects', 'repos', 'git', 'github', 'GitHub',
    'work', 'workspace', 'Workspace', 'workspaces', 'Developer', 'Documents/GitHub', 'Documents/Code',
    'Documents/Projects', 'source/repos',
];

/**
 * The code folders worth scanning on `platform`. On macOS, reading
 * `~/Documents` makes the OS ask "ECA would like to access files in your
 * Documents folder" in the middle of the walkthrough: skip it there.
 */
export function codeDirsFor(platform: NodeJS.Platform): string[] {
    return platform === 'darwin' ? CODE_DIRS.filter((d) => !d.startsWith('Documents/')) : CODE_DIRS;
}

/** Folder entries looked at per directory (huge folders aren't code folders). */
const MAX_ENTRIES_PER_DIR = 400;
/** The suggestions are a nicety: never hold the walkthrough up for long. */
const SCAN_DEADLINE_MS = 1500;

/** Marker file → language, checked in order. */
const LANGUAGE_MARKERS: Array<[string, string]> = [
    ['tsconfig.json', 'TypeScript'],
    ['deps.edn', 'Clojure'],
    ['project.clj', 'Clojure'],
    ['bb.edn', 'Clojure'],
    ['Cargo.toml', 'Rust'],
    ['go.mod', 'Go'],
    ['pyproject.toml', 'Python'],
    ['requirements.txt', 'Python'],
    ['setup.py', 'Python'],
    ['build.gradle.kts', 'Kotlin'],
    ['build.gradle', 'Java'],
    ['pom.xml', 'Java'],
    ['build.sbt', 'Scala'],
    ['mix.exs', 'Elixir'],
    ['Gemfile', 'Ruby'],
    ['composer.json', 'PHP'],
    ['Package.swift', 'Swift'],
    ['pubspec.yaml', 'Dart'],
    ['package.json', 'JavaScript'],
    ['flake.nix', 'Nix'],
];

async function exists(p: string): Promise<boolean> {
    try {
        await fs.promises.access(p);
        return true;
    } catch {
        return false;
    }
}

async function mtimeOf(p: string): Promise<number> {
    try {
        return (await fs.promises.stat(p)).mtimeMs;
    } catch {
        return 0;
    }
}

async function describeRepo(dir: string): Promise<string> {
    for (const [file, language] of LANGUAGE_MARKERS) {
        if (await exists(path.join(dir, file))) return `git · ${language}`;
    }
    return 'git';
}

/**
 * Git repositories under the usual code folders of `home` (two levels
 * deep, e.g. `~/dev/eca` and `~/dev/oss/eca`), most recently used first.
 * Bounded: at most `maxDirs` directory listings, `MAX_ENTRIES_PER_DIR`
 * entries each, and `deadlineMs` overall (slow or network disks) —
 * whatever was found by then is returned.
 */
export async function findGitRepos(
    home: string,
    limit = 5,
    maxDirs = 300,
    deadlineMs = SCAN_DEADLINE_MS,
    platform: NodeJS.Platform = process.platform,
): Promise<FolderSuggestion[]> {
    const repos = new Map<string, number>();
    const seenRoots = new Set<string>();
    let budget = maxDirs;
    const deadline = Date.now() + deadlineMs;
    const outOfTime = (): boolean => Date.now() > deadline;

    const scan = async (dir: string, depth: number): Promise<void> => {
        if (budget <= 0 || outOfTime()) return;
        budget--;
        let entries: fs.Dirent[];
        try {
            entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
            return;
        }
        const subdirs: string[] = [];
        for (const e of entries.slice(0, MAX_ENTRIES_PER_DIR)) {
            if (outOfTime()) break;
            if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue;
            const child = path.join(dir, e.name);
            const git = path.join(child, '.git');
            if (await exists(git)) {
                // .git/index changes on checkouts, adds and commits.
                const used = Math.max(await mtimeOf(path.join(git, 'index')), await mtimeOf(git));
                repos.set(child, used);
            } else if (depth > 1) {
                subdirs.push(child);
            }
        }
        for (const sub of subdirs) await scan(sub, depth - 1);
    };

    for (const rel of codeDirsFor(platform)) {
        if (outOfTime()) break;
        const dir = path.join(home, rel);
        let real: string;
        try {
            if (!(await fs.promises.stat(dir)).isDirectory()) continue;
            // `Code` and `code` are the same folder on case-insensitive disks.
            real = await fs.promises.realpath(dir);
        } catch {
            continue;
        }
        if (seenRoots.has(real)) continue;
        seenRoots.add(real);
        await scan(dir, 2);
    }

    const top = Array.from(repos.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit);
    return Promise.all(top.map(async ([dir, lastUsed]) => {
        const uri = pathToFileURL(dir).href;
        return {
            uri,
            name: path.basename(dir),
            path: workspaceDisplayPath(uri),
            note: await describeRepo(dir),
            lastUsed,
        };
    }));
}
