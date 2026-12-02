// ============================================================
// Shared constants — extracted from across the codebase
// ============================================================

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { isFlatpakPrivateXdgDir } from './flatpak';

// ── GitHub / Server ──

export const GITHUB_RELEASES_API = 'https://api.github.com/repos/editor-code-assistant/eca/releases';
export const GITHUB_RELEASES_DOWNLOAD = 'https://github.com/editor-code-assistant/eca/releases/download';
export const USER_AGENT = 'eca-desktop';

// ── Client info (sent during JSON-RPC initialize) ──

export const CLIENT_NAME = 'Desktop';
export const CLIENT_VERSION: string = require('../../package.json').version;

// ── Data directory ──

export const DATA_DIR_NAME = '.eca-desktop';

/**
 * Directory holding the desktop's own state (preferences, workspaces,
 * chat metadata, logs, the managed server binary). `~/.eca-desktop` by
 * default; the `ECA_DESKTOP_DATA_DIR` environment variable points it
 * elsewhere (a relative path is resolved against the working directory)
 * — handy for trying the app or running it under automation without
 * touching the real profile.
 */
export function getDataDir(): string {
    const override = process.env.ECA_DESKTOP_DATA_DIR?.trim();
    const dir = override
        ? path.resolve(override)
        : path.join(os.homedir(), DATA_DIR_NAME);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
}

// ── ECA global config path ──

/**
 * Resolves the absolute path to the ECA global config JSON file.
 *
 * Resolution order:
 *   1. `ECA_CONFIG_PATH` environment variable (absolute path), if set.
 *      (Desktop-only override; the eca server has no such variable.)
 *   2. `$XDG_CONFIG_HOME/eca/config.json` if `XDG_CONFIG_HOME` is set —
 *      unless it is the Flatpak per-app remap (`~/.var/app/<id>/config`),
 *      which the sandbox always exports and no user chose. Honoring it
 *      would make the desktop edit a config that the eca server (spawned
 *      on the host under Flatpak) never reads.
 *   3. `~/.config/eca/config.json` on ALL platforms, including Windows.
 *
 * 2-3 deliberately mirror the eca server's own resolution
 * (`eca.shared/global-config-dir`: XDG_CONFIG_HOME, else ~/.config/eca —
 * it never reads %APPDATA%). The desktop used to prefer %APPDATA% on
 * win32, which made it edit a config the server never read.
 *
 * Note: this does not touch the filesystem. Creation is the caller's
 * responsibility.
 */
export function getGlobalConfigPath(): string {
    const override = process.env.ECA_CONFIG_PATH;
    if (override && override.trim().length > 0) {
        return override;
    }

    const xdg = process.env.XDG_CONFIG_HOME;
    if (xdg && xdg.trim().length > 0 && !isFlatpakPrivateXdgDir(xdg)) {
        return path.join(xdg, 'eca', 'config.json');
    }

    return path.join(os.homedir(), '.config', 'eca', 'config.json');
}

// ── Platform artifacts ──

export const PLATFORM_ARTIFACTS: Record<string, Record<string, string>> = {
    darwin: {
        x64: 'eca-native-macos-amd64.zip',
        arm64: 'eca-native-macos-aarch64.zip',
    },
    linux: {
        x64: 'eca-native-static-linux-amd64.zip',
        arm64: 'eca-native-linux-aarch64.zip',
    },
    win32: {
        x64: 'eca-native-windows-amd64.zip',
    },
};

// ── MIME types ──

export const MIME_TO_EXTENSION: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/svg+xml': 'svg',
};

// ── External URLs ──

export const DOCS_URL = 'https://eca.dev';
export const ISSUES_URL = 'https://github.com/editor-code-assistant/eca-desktop/issues';

// Latest published (non-draft, non-prerelease) desktop release: the API
// endpoint backs the update notice for builds electron-updater can't
// update in place (portable Windows exe); the page is what it opens.
export const DESKTOP_LATEST_RELEASE_API = 'https://api.github.com/repos/editor-code-assistant/eca-desktop/releases/latest';
export const DESKTOP_LATEST_RELEASE_URL = 'https://github.com/editor-code-assistant/eca-desktop/releases/latest';

// ── HTTP ──

export const HTTP_TIMEOUT_MS = 30_000;
export const DOWNLOAD_TIMEOUT_MS = 300_000; // 5 minutes for large binaries
// Retry up to 3 times (so a total of 4 attempts) with exponential backoff.
// Pre-launch we were only retrying once which meant a single transient GitHub
// hiccup dead-ended the first-run download — see audit finding S2.
export const DOWNLOAD_MAX_RETRIES = 3;
export const DOWNLOAD_RETRY_DELAY_MS = 2_000;
// Exponential backoff factor used by downloadFile: delay = base * factor^attempt.
export const DOWNLOAD_RETRY_BACKOFF_FACTOR = 2;

// Retry policy for small HTTP fetches (releases API, sha256sums.txt).
// Same 4-attempt budget as downloads but with a tighter base delay (1s
// vs 2s) since these payloads are tiny and each attempt is already
// capped at HTTP_TIMEOUT_MS. Without retries here, a single blip on
// api.github.com silently skipped checksum verification or forced the
// cached-binary fallback path.
export const HTTP_MAX_RETRIES = 3;
export const HTTP_RETRY_DELAY_MS = 1_000;
export const HTTP_RETRY_BACKOFF_FACTOR = 2;

// ── Renderer content batching ──

// While the model streams, the server emits one `chat/contentReceived`
// notification per delta. Forwarding each as its own IPC message used to
// cost the renderer two structured clones plus a Redux dispatch and a
// full React render per token, saturating its main thread — clicks (like
// the Stop button, issue #11) then sat in the input queue for seconds.
// The bridge instead coalesces content events and flushes them as a
// single `chat/batchContentReceived` (one Immer draft, one render) every
// CONTENT_BATCH_MS, or sooner if the buffer reaches
// CONTENT_BATCH_MAX_EVENTS. ~30 flushes/sec is imperceptible for
// streaming text while cutting renderer work by an order of magnitude.
export const CONTENT_BATCH_MS = 33;
export const CONTENT_BATCH_MAX_EVENTS = 200;

// ── Long chats ──

// Messages of a chat streamed when it is opened (`chat/open` `limit`)
// and when the server makes one (a fork, a side question; the
// `incrementalUpdates` capability): older ones are paged in as the
// reader scrolls up (`chat/history`), instead of the whole history
// crossing the wire, the IPC and the renderer at once.
export const HISTORY_PAGE_SIZE = 50;

// ── Server lifecycle ──

// Hard deadline for the `initialize` JSON-RPC round-trip. If the spawned
// server never replies (e.g. it crashed on startup but its stderr was
// swallowed, or it wrote garbage to stdout that vscode-jsonrpc is still
// trying to parse), we fail the session instead of hanging forever.
export const SERVER_INIT_TIMEOUT_MS = 30_000;

// Grace window after SIGTERM before escalating to SIGKILL. Gives the
// server a chance to flush logs and persist state, but bounded so a
// wedged server can't block app quit indefinitely.
export const SERVER_STOP_GRACE_MS = 3_000;

// Auto-restart policy: up to N attempts with exponential backoff.
// After exhausting retries the session flips to Failed and stays there
// until the user manually restarts.
export const SERVER_RESTART_MAX_ATTEMPTS = 3;
export const SERVER_RESTART_BASE_DELAY_MS = 1_000;

// Minimum ECA server version this client is known to work against.
// Bumped manually as the protocol evolves; a mismatch only produces a
// warning log today (not a hard failure) so users with older servers
// can still launch.
export const MIN_SERVER_VERSION = '0.0.0';
