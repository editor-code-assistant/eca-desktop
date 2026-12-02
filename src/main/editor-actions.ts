// ============================================================
// Editor actions — desktop-specific handlers (file, clipboard, URLs)
// ============================================================

import type { BrowserWindow} from 'electron';
import { app, dialog, shell } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    parse as jsoncParse,
    printParseErrorCode,
    type ParseError,
} from 'jsonc-parser';
import { MIME_TO_EXTENSION, getGlobalConfigPath } from './constants';
import { isAllowedExternalUrl } from './security/url-allowlist';
import type {
    EditorOpenUrlData,
    EditorSaveFileData,
    EditorSaveClipboardImageData,
    EditorSaveClipboardImageResult,
    EditorSaveImageData,
    EditorReadGlobalConfigResult,
    EditorWriteGlobalConfigData,
    EditorWriteGlobalConfigResult,
} from './protocol';

export function openUrl(data: EditorOpenUrlData): void {
    // Allowlist check — reject javascript:, file:, vscode:, and any
    // other non-http(s)/mailto scheme that could be weaponized via
    // `shell.openExternal`.
    if (!isAllowedExternalUrl(data.url)) {
        console.warn('[EditorActions] openUrl refused — disallowed scheme:', data.url);
        return;
    }
    // No browser / no handler for the scheme: log it rather than leave an
    // unhandled rejection.
    shell.openExternal(data.url).catch((err: unknown) => {
        console.warn('[EditorActions] Could not open', data.url, err);
    });
}

export async function saveFile(mainWindow: BrowserWindow, data: EditorSaveFileData): Promise<void> {
    const defaultName = data.defaultName || 'chat-export.md';
    const result = await dialog.showSaveDialog(mainWindow, {
        defaultPath: path.join(os.homedir(), defaultName),
        filters: [
            { name: 'Markdown', extensions: ['md'] },
            { name: 'All Files', extensions: ['*'] },
        ],
    });
    if (!result.canceled && result.filePath) {
        fs.writeFileSync(result.filePath, data.content, 'utf-8');
    }
}

/**
 * Files or a folder to add as context, picked in an open dialog (several
 * at once), starting in `defaultPath` (the workspace). Empty when cancelled.
 * Windows and Linux can't pick files and folders in one dialog: the chat
 * asks for one kind or the other.
 */
export async function pickPaths(mainWindow: BrowserWindow, data: { kind: 'files' | 'folder'; defaultPath?: string }): Promise<string[]> {
    const folder = data.kind === 'folder';
    const result = await dialog.showOpenDialog(mainWindow, {
        title: folder ? 'Add folders as context' : 'Add files as context',
        ...(data.defaultPath ? { defaultPath: data.defaultPath } : {}),
        properties: [folder ? 'openDirectory' : 'openFile', 'multiSelections'],
    });
    return result.canceled ? [] : result.filePaths;
}

// Cap clipboard image size at 20 MB after base64 decoding. Anything
// bigger is almost certainly a mis-paste (e.g. a huge buffer) rather
// than a legitimate screenshot, and writing it would waste disk/IPC.
export const MAX_CLIPBOARD_IMAGE_BYTES = 20 * 1_048_576;

// Several images pasted at once arrive within the same millisecond: a
// counter keeps their temp files apart.
let clipboardImageSeq = 0;

/**
 * Saves a pasted image to a temp file for the chat to attach. Always
 * answers (the webview waits for it): the file, or why there's none.
 */
export function saveClipboardImage(data: EditorSaveClipboardImageData): EditorSaveClipboardImageResult {
    const { base64Data, mimeType, requestId } = data;
    const ext = MIME_TO_EXTENSION[mimeType] || 'png';
    const tmpPath = path.join(os.tmpdir(), `eca-screenshot-${Date.now()}-${++clipboardImageSeq}.${ext}`);

    // Checked before decoding too: base64 takes 4 characters per 3 bytes.
    const decodedSize = typeof base64Data === 'string' ? Math.floor((base64Data.length * 3) / 4) : 0;
    if (decodedSize > MAX_CLIPBOARD_IMAGE_BYTES + 2) {
        console.warn(`[EditorActions] saveClipboardImage refused — image too large (~${decodedSize} bytes, max ${MAX_CLIPBOARD_IMAGE_BYTES})`);
        return { requestId, error: 'too-large', size: decodedSize, max: MAX_CLIPBOARD_IMAGE_BYTES };
    }
    const buffer = Buffer.from(typeof base64Data === 'string' ? base64Data : '', 'base64');
    if (buffer.length > MAX_CLIPBOARD_IMAGE_BYTES) {
        console.warn(
            `[EditorActions] saveClipboardImage refused — image too large (${buffer.length} bytes, max ${MAX_CLIPBOARD_IMAGE_BYTES})`,
        );
        return { requestId, error: 'too-large', size: buffer.length, max: MAX_CLIPBOARD_IMAGE_BYTES };
    }

    try {
        fs.writeFileSync(tmpPath, buffer);
        return { requestId, path: tmpPath };
    } catch (err) {
        console.error('[EditorActions] Failed to save clipboard image:', err);
        return { requestId, error: 'failed' };
    }
}

// ── Images of the chat ──

// Chat images weigh a few MB at most (the server's view_image reads files
// up to 5 MB): anything far bigger is refused rather than written.
const MAX_SAVED_IMAGE_BYTES = 50 * 1_048_576;

// Where the last image was saved in this run: the next save starts there.
let lastImageDir: string | null = null;

function imageSaveDir(): string {
    if (lastImageDir && fs.existsSync(lastImageDir)) return lastImageDir;
    try {
        return app.getPath('downloads');
    } catch {
        return os.homedir();
    }
}

/** The file name to suggest: no directories, only plain characters. */
function safeImageName(name: unknown, mediaType: string): string {
    const base = typeof name === 'string' ? path.posix.basename(name.replace(/\\/g, '/')) : '';
    const cleaned = base.replace(/[^\w.-]/g, '_').replace(/^\.+/, '');
    return cleaned || `eca-image.${MIME_TO_EXTENSION[mediaType] ?? 'png'}`;
}

/**
 * Saves an image of the chat (e.g. the one `view_image` read) to a file the
 * user picks in a save dialog, which starts where the last image was saved,
 * else in Downloads. The bytes are written as they came.
 */
export async function saveImage(mainWindow: BrowserWindow, data: EditorSaveImageData): Promise<void> {
    const mediaType = typeof data.mediaType === 'string' ? data.mediaType.toLowerCase() : '';
    if (!/^image\/[\w.+-]+$/.test(mediaType) || typeof data.base64 !== 'string') {
        console.warn('[EditorActions] saveImage refused — not an image:', data.mediaType);
        return;
    }
    // Checked before decoding: base64 takes 4 characters per 3 bytes.
    if (data.base64.length * 0.75 > MAX_SAVED_IMAGE_BYTES) {
        console.warn(`[EditorActions] saveImage refused — image too large (max ${MAX_SAVED_IMAGE_BYTES} bytes)`);
        return;
    }
    const bytes = Buffer.from(data.base64, 'base64');
    if (bytes.length === 0) {
        console.warn('[EditorActions] saveImage refused — empty image');
        return;
    }

    const name = safeImageName(data.defaultName, mediaType);
    const ext = path.extname(name).slice(1).toLowerCase();
    const result = await dialog.showSaveDialog(mainWindow, {
        title: 'Save Image',
        defaultPath: path.join(imageSaveDir(), name),
        filters: [
            ...(ext ? [{ name: `${ext.toUpperCase()} image`, extensions: [ext] }] : []),
            { name: 'All Files', extensions: ['*'] },
        ],
    });
    if (result.canceled || !result.filePath) return;

    try {
        fs.writeFileSync(result.filePath, bytes);
        lastImageDir = path.dirname(result.filePath);
    } catch (err) {
        console.error('[EditorActions] Failed to save image:', err);
        await dialog.showMessageBox(mainWindow, {
            type: 'error',
            message: 'Couldn\'t save the image',
            detail: (err as Error).message,
        });
    }
}

// ── ECA global config ──

const EMPTY_GLOBAL_CONFIG = '{}\n';

/**
 * Ensures the global config file exists. Creates parent dirs and seeds the
 * file with `{}` if missing, so `shell.openPath` and subsequent reads always
 * succeed. Returns the absolute path.
 */
function ensureGlobalConfigExists(): string {
    const configPath = getGlobalConfigPath();
    if (!fs.existsSync(configPath)) {
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        fs.writeFileSync(configPath, EMPTY_GLOBAL_CONFIG, 'utf-8');
    }
    return configPath;
}

/**
 * Opens the ECA global config file in the OS-default editor. Creates the
 * file (seeded with `{}`) if missing so the OS does not error on a missing
 * path.
 */
export function openGlobalConfig(): void {
    try {
        const configPath = ensureGlobalConfigExists();
        shell.openPath(configPath).then((err) => {
            if (err) {
                console.error('[EditorActions] shell.openPath returned error:', err);
            }
        });
    } catch (err) {
        console.error('[EditorActions] openGlobalConfig failed:', err);
    }
}

/**
 * Reads the ECA global config file from disk. Never throws: if the file does
 * not exist yet, returns `{ contents: '', exists: false }` so the UI can seed
 * a blank editor without a scary error banner. A read error (EPERM, etc.)
 * is returned in `error`.
 */
export function readGlobalConfig(): EditorReadGlobalConfigResult {
    const configPath = getGlobalConfigPath();
    if (!fs.existsSync(configPath)) {
        return { contents: '', path: configPath, exists: false };
    }
    try {
        const contents = fs.readFileSync(configPath, 'utf-8');
        return { contents, path: configPath, exists: true };
    } catch (err) {
        console.error('[EditorActions] readGlobalConfig failed:', err);
        return {
            contents: '',
            path: configPath,
            exists: true,
            error: (err as Error).message,
        };
    }
}

/**
 * Writes the ECA global config file after validating that the contents
 * parse as JSONC (JSON with Comments — `//`, `/* … *\/`, and trailing
 * commas tolerated, matching what the ECA server accepts). Writes
 * atomically via a temp file + rename so a mid-write crash does not leave
 * a truncated file. On parse failure the file on disk is left untouched
 * and `{ ok: false, error }` is returned.
 */
// Hard cap on global-config size. 1 MB is wildly more than any
// realistic hand-authored JSONC config; rejecting here prevents a
// malicious renderer from wedging the main process into writing an
// oversized file.
const MAX_GLOBAL_CONFIG_BYTES = 1_048_576;

export function writeGlobalConfig(data: EditorWriteGlobalConfigData): EditorWriteGlobalConfigResult {
    if (Buffer.byteLength(data.contents, 'utf-8') > MAX_GLOBAL_CONFIG_BYTES) {
        return { ok: false, error: 'Config file too large (max 1MB)' };
    }

    const errors: ParseError[] = [];
    jsoncParse(data.contents, errors, {
        allowTrailingComma: true,
        allowEmptyContent: true,
    });
    if (errors.length > 0) {
        const first = errors[0];
        return {
            ok: false,
            error: `Invalid JSONC: ${printParseErrorCode(first.error)} at offset ${first.offset}`,
        };
    }

    const configPath = getGlobalConfigPath();
    try {
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        const tmpPath = `${configPath}.tmp-${process.pid}-${Date.now()}`;
        fs.writeFileSync(tmpPath, data.contents, 'utf-8');
        fs.renameSync(tmpPath, configPath);
        return { ok: true, path: configPath };
    } catch (err) {
        console.error('[EditorActions] writeGlobalConfig failed:', err);
        return { ok: false, error: (err as Error).message };
    }
}
