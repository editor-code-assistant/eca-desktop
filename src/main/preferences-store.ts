// ============================================================
// Preferences store — persists user preferences to disk
// ============================================================

import * as path from 'path';
import { getDataDir } from './constants';
import { readJsonFile, writeFileAtomic } from './json-file';

/** Visual theme for the desktop shell: a built-in one, `system` (follows
 *  the OS light/dark setting) or a user theme from the themes folder
 *  (`custom:<file name>`, see themes.ts). When the field is absent, the
 *  renderer falls back to 'dark' (the historical default) so existing
 *  users see no change until they explicitly pick another one. */
export type BuiltInTheme = 'light' | 'dark' | 'system';
export type Theme = BuiltInTheme | `custom:${string}`;

export const VALID_THEMES: ReadonlyArray<BuiltInTheme> = ['light', 'dark', 'system'];

const CUSTOM_THEME_ID = /^custom:[a-z0-9][a-z0-9._-]{0,63}$/;

export function isValidTheme(value: unknown): value is Theme {
    return typeof value === 'string'
        && ((VALID_THEMES as readonly string[]).includes(value) || CUSTOM_THEME_ID.test(value));
}

/** Chat column width on wide windows: `auto` follows the window (80 % of
 *  the chat area, 52–100rem); the others are fixed (52rem, 64rem, all). */
export type ChatWidth = 'auto' | 'comfortable' | 'wide' | 'full';
export const VALID_CHAT_WIDTHS: ReadonlyArray<ChatWidth> = ['auto', 'comfortable', 'wide', 'full'];

/** The chat's side panel (changes, tasks, context): `auto` opens it on
 *  wide windows, `open` keeps it open, `closed` keeps it closed. */
export type SidePanelMode = 'auto' | 'open' | 'closed';
export const VALID_SIDE_PANEL_MODES: ReadonlyArray<SidePanelMode> = ['auto', 'open', 'closed'];
const SIDE_PANEL_MIN_WIDTH = 280;
const SIDE_PANEL_MAX_WIDTH = 4000;

/** Spacing of the sidebar rows. */
export type Density = 'comfortable' | 'compact';
export const VALID_DENSITIES: ReadonlyArray<Density> = ['comfortable', 'compact'];

/** `#rrggbb` (what `<input type="color">` produces). */
export function isHexColor(value: unknown): value is string {
    return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
}

/** A CSS font-family list (names, quotes, commas, spaces — nothing that could end the declaration). */
export function isFontFamily(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 200 && /^[\w\s,'"().-]+$/.test(value);
}

/** What the app reopens on launch:
 *  - `restore`: the sidebar workspaces, waking the last active one on its last chat;
 *  - `restore-new`: the sidebar workspaces, waking the last active one on a new chat;
 *  - `empty`: nothing — the sidebar starts empty (folders stay in recents). */
export type StartupRestore = 'restore' | 'restore-new' | 'empty';
export const VALID_STARTUP_RESTORE: ReadonlyArray<StartupRestore> = ['restore', 'restore-new', 'empty'];

/** How deleting a chat is confirmed: an undo toast, or a dialog up front. */
export type DeleteMode = 'undo' | 'confirm';
export const VALID_DELETE_MODES: ReadonlyArray<DeleteMode> = ['undo', 'confirm'];

/** What Enter does in the composer while ECA works: steer the running
 *  turn, or queue a follow-up (Ctrl/⌘+Enter does the other). */
export type EnterWhileWorking = 'steer' | 'queue';
export const VALID_ENTER_WHILE_WORKING: ReadonlyArray<EnterWhileWorking> = ['steer', 'queue'];

/** How a file the chat names opens (Ctrl/⌘+click, "Open"): the system's
 *  default app, an editor at the line, or the user's own command. */
export type OpenFilesWith = 'system' | 'vscode' | 'cursor' | 'zed' | 'custom';
export const VALID_OPEN_FILES_WITH: ReadonlyArray<OpenFilesWith> = ['system', 'vscode', 'cursor', 'zed', 'custom'];

/** Animations: follow the system's reduced-motion setting, or force it. */
export type MotionPref = 'system' | 'reduce' | 'full';
export const VALID_MOTION: ReadonlyArray<MotionPref> = ['system', 'reduce', 'full'];

/** Sidebar workspace order. `manual` keeps the order workspaces were added / moved to. */
export type WorkspaceSort = 'manual' | 'name' | 'recent';
export const VALID_WORKSPACE_SORTS: ReadonlyArray<WorkspaceSort> = ['manual', 'name', 'recent'];

export const DEFAULT_AUTO_SLEEP_MINUTES = 30;
export const DEFAULT_MAX_AWAKE_WORKSPACES = 3;
const AUTO_SLEEP_MAX_MINUTES = 24 * 60;
const MAX_AWAKE_LIMIT = 20;

function isOneOf<T extends string>(values: ReadonlyArray<T>, value: unknown): value is T {
    return typeof value === 'string' && (values as readonly string[]).includes(value);
}

/** Effective idle minutes before a background workspace sleeps (0 = never). */
export function autoSleepMinutes(prefs: Preferences): number {
    return prefs.autoSleepMinutes ?? DEFAULT_AUTO_SLEEP_MINUTES;
}

/** Effective cap on workspaces with a running server (0 = unlimited). */
export function maxAwakeWorkspaces(prefs: Preferences): number {
    return prefs.maxAwakeWorkspaces ?? DEFAULT_MAX_AWAKE_WORKSPACES;
}

export interface Preferences {
    schemaVersion: 1;
    /** Absolute path to a user-provided ECA server binary. When set, the
     *  desktop app skips auto-download/version checks and uses this binary
     *  directly. When unset or empty, the managed binary under
     *  ~/.eca-desktop/ is used (auto-downloaded from GitHub releases). */
    serverBinaryPath?: string;
    /** UI theme of the whole window (the shell — sidebar, settings,
     *  dialogs — and the embedded chat webview via --eca-* overrides).
     *  When unset, the renderer defaults to 'dark'. */
    theme?: Theme;
    /** Whether the sidebar is collapsed to an icon rail (48px) instead of
     *  the full 260px width. When unset, defaults to `false` (expanded). */
    sidebarCollapsed?: boolean;
    /** Whether to resolve the user's login+interactive shell env (PATH,
     *  HOMEBREW_PREFIX, NVM_DIR, ...) before spawning the ECA server.
     *  Mitigates the macOS/Linux "GUI app launched from Finder/launchctl
     *  doesn't inherit dotfile PATH" problem. No-op on Windows. When
     *  unset, defaults to `true`. */
    resolveShellEnv?: boolean;
    /** Maximum wall-clock time in milliseconds for the shell to print
     *  its env. Clamped to `[1_000, 120_000]` on set. When unset,
     *  defaults to `10_000`. */
    shellEnvResolutionTimeoutMs?: number;
    /** Whether to send the app's process ID on `initialize`: the ECA
     *  server watches it and exits when the app does. Turn off when the
     *  server runs inside a sandbox that hides or remaps the host's PIDs
     *  (a custom server binary wrapping it in Docker, Podman, ...), where
     *  the server would see an invalid PID and shut down right after
     *  starting. When unset, defaults to `true`. */
    sendProcessId?: boolean;
    /** What to reopen on launch. When unset, defaults to `restore`. */
    startupRestore?: StartupRestore;
    /** Minutes without activity after which a background workspace's ECA
     *  server is stopped ("sleeping"); its chats stay listed and opening
     *  one wakes it. `0` disables auto-sleep. Clamped to `[0, 1440]`.
     *  When unset, defaults to 30. */
    autoSleepMinutes?: number;
    /** Maximum number of workspaces with a running server. Waking one
     *  more puts the least recently used idle background workspace to
     *  sleep. `0` means unlimited. Clamped to `[0, 20]`. When unset,
     *  defaults to 3. */
    maxAwakeWorkspaces?: number;
    /** Delete chats right away with an undo toast, or confirm first.
     *  When unset, defaults to `undo`. */
    deleteMode?: DeleteMode;
    /** What Enter does while ECA works (read by the chat webview). When
     *  unset, defaults to `steer`. */
    enterWhileWorking?: EnterWhileWorking;
    /** How files named in the chat open. When unset, `system` (the
     *  system's default app for the file). */
    openFilesWith?: OpenFilesWith;
    /** The command of `openFilesWith: 'custom'`, e.g. `idea --line {line} {file}`
     *  ({file}, {line}, {column} are filled in; the file goes last when absent). */
    openFilesCommand?: string;
    /** Animations. When unset, `system` (follows reduced motion). */
    motion?: MotionPref;
    /** Sidebar workspace order. When unset, defaults to `manual`. */
    workspaceSort?: WorkspaceSort;
    /** Hide sleeping workspaces from the sidebar (the current one always
     *  shows). When unset, defaults to `false`. */
    hideSleepingWorkspaces?: boolean;
    /** The first-run setup was finished or skipped. When unset, a fresh
     *  install (no workspace, no recent folder) shows it on launch. */
    onboardingCompleted?: boolean;

    // ── Appearance (applied by the renderer, see theme-bootstrap.ts) ──

    /** Accent color (`#rrggbb`) for buttons, selection and focus. When
     *  unset, the theme's own accent (ECA teal for the built-ins). */
    accent?: string;
    /** Font family of the interface. When unset, the system UI font. */
    uiFont?: string;
    /** Font family of code blocks, diffs and logs. When unset, the theme's. */
    codeFont?: string;
    /** Chat column width on wide windows. When unset, `auto`. */
    chatWidth?: ChatWidth;
    /** Grow the chat text a little (up to 12.5 %) as an `auto` column
     *  gets wide. When unset, defaults to `true`. */
    growChatText?: boolean;
    /** The chat's side panel. When unset, `auto`. */
    sidePanel?: SidePanelMode;
    /** Width of the docked side panel in px, set by dragging its edge.
     *  When unset, 28 % of the area right of the sidebar (380–640px). */
    sidePanelWidth?: number;
    /** Sidebar row spacing. When unset, `comfortable`. */
    density?: Density;

    // ── Notifications (see notifications.ts) ──

    /** Tell when a chat the user isn't looking at finishes. Default on. */
    notifyFinished?: boolean;
    /** Tell when a chat waits for a tool-call approval. Default on. */
    notifyApproval?: boolean;
    /** Use OS notifications while the window is in the background (in-app
     *  toasts otherwise). Default on. */
    systemNotifications?: boolean;
}

const SHELL_ENV_TIMEOUT_MIN_MS = 1_000;
const SHELL_ENV_TIMEOUT_MAX_MS = 120_000;

/** Floor and clamp a numeric preference; anything non-numeric becomes undefined. */
function clampInt(value: unknown, min: number, max: number): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
    return Math.min(max, Math.max(min, Math.floor(value)));
}

const DEFAULT_PREFERENCES: Preferences = {
    schemaVersion: 1,
};

const BOOLEAN_PREFERENCES = [
    'sidebarCollapsed', 'resolveShellEnv', 'sendProcessId', 'hideSleepingWorkspaces', 'onboardingCompleted',
    'notifyFinished', 'notifyApproval', 'systemNotifications', 'growChatText',
] as const;

/**
 * Make preferences safe to use: invalid values are dropped (the
 * documented default applies) and numbers are floored and clamped. Runs
 * on every patch (`set`) and on the file read from disk (`load`), which
 * may have been edited by hand or written by another version. Unknown
 * keys are kept (a newer version's settings survive a downgrade).
 */
export function normalizePreferences(input: Record<string, unknown>): Preferences {
    const merged = { ...input, schemaVersion: 1 } as Preferences & Record<string, unknown>;

    // Normalize: empty / whitespace-only (or non-string) server path -> unset.
    if (merged.serverBinaryPath !== undefined) {
        const trimmed = typeof merged.serverBinaryPath === 'string' ? merged.serverBinaryPath.trim() : '';
        if (trimmed === '') {
            delete merged.serverBinaryPath;
        } else {
            merged.serverBinaryPath = trimmed;
        }
    }

    // Normalize: invalid theme values -> unset (renderer falls back to 'dark').
    if (merged.theme !== undefined && !isValidTheme(merged.theme)) {
        delete merged.theme;
    }

    // Normalize the shell-env timeout. Non-numeric / non-finite values
    // are dropped (renderer falls back to the default); finite values
    // are clamped into the supported range so a typo can't disable
    // the resolver outright or wedge it for two minutes.
    if (merged.shellEnvResolutionTimeoutMs !== undefined) {
        const t = merged.shellEnvResolutionTimeoutMs;
        if (typeof t !== 'number' || !Number.isFinite(t)) {
            delete merged.shellEnvResolutionTimeoutMs;
        } else {
            merged.shellEnvResolutionTimeoutMs = Math.min(
                SHELL_ENV_TIMEOUT_MAX_MS,
                Math.max(SHELL_ENV_TIMEOUT_MIN_MS, Math.floor(t)),
            );
        }
    }

    // Normalize the workspace/sidebar preferences: unknown enum values
    // are dropped (the app falls back to the documented default) and
    // numbers are floored and clamped so a bad value can't, say, put
    // every workspace to sleep immediately.
    if (merged.startupRestore !== undefined && !isOneOf(VALID_STARTUP_RESTORE, merged.startupRestore)) {
        delete merged.startupRestore;
    }
    if (merged.deleteMode !== undefined && !isOneOf(VALID_DELETE_MODES, merged.deleteMode)) {
        delete merged.deleteMode;
    }
    if (merged.enterWhileWorking !== undefined && !isOneOf(VALID_ENTER_WHILE_WORKING, merged.enterWhileWorking)) {
        delete merged.enterWhileWorking;
    }
    if (merged.openFilesWith !== undefined && !isOneOf(VALID_OPEN_FILES_WITH, merged.openFilesWith)) {
        delete merged.openFilesWith;
    }
    if (merged.openFilesCommand !== undefined) {
        const command = typeof merged.openFilesCommand === 'string' ? merged.openFilesCommand.trim().slice(0, 500) : '';
        if (command) merged.openFilesCommand = command;
        else delete merged.openFilesCommand;
    }
    if (merged.motion !== undefined && !isOneOf(VALID_MOTION, merged.motion)) delete merged.motion;
    if (merged.workspaceSort !== undefined && !isOneOf(VALID_WORKSPACE_SORTS, merged.workspaceSort)) {
        delete merged.workspaceSort;
    }
    for (const key of BOOLEAN_PREFERENCES) {
        if (merged[key] !== undefined && typeof merged[key] !== 'boolean') Reflect.deleteProperty(merged, key);
    }
    // Appearance: invalid values (or '' from a "Default" choice) → unset.
    if (merged.accent !== undefined) {
        if (isHexColor(merged.accent)) merged.accent = merged.accent.toLowerCase();
        else delete merged.accent;
    }
    if (merged.uiFont !== undefined && !isFontFamily(merged.uiFont)) delete merged.uiFont;
    if (merged.codeFont !== undefined && !isFontFamily(merged.codeFont)) delete merged.codeFont;
    if (merged.chatWidth !== undefined && !isOneOf(VALID_CHAT_WIDTHS, merged.chatWidth)) delete merged.chatWidth;
    if (merged.sidePanel !== undefined && !isOneOf(VALID_SIDE_PANEL_MODES, merged.sidePanel)) delete merged.sidePanel;
    merged.sidePanelWidth = clampInt(merged.sidePanelWidth, SIDE_PANEL_MIN_WIDTH, SIDE_PANEL_MAX_WIDTH);
    if (merged.sidePanelWidth === undefined) delete merged.sidePanelWidth;
    if (merged.density !== undefined && !isOneOf(VALID_DENSITIES, merged.density)) delete merged.density;
    merged.autoSleepMinutes = clampInt(merged.autoSleepMinutes, 0, AUTO_SLEEP_MAX_MINUTES);
    if (merged.autoSleepMinutes === undefined) delete merged.autoSleepMinutes;
    merged.maxAwakeWorkspaces = clampInt(merged.maxAwakeWorkspaces, 0, MAX_AWAKE_LIMIT);
    if (merged.maxAwakeWorkspaces === undefined) delete merged.maxAwakeWorkspaces;
    return merged;
}

export class PreferencesStore {
    private filePath: string;
    private preferences: Preferences = { ...DEFAULT_PREFERENCES };

    constructor() {
        this.filePath = path.join(getDataDir(), 'preferences.json');
        this.load();
    }

    load(): void {
        // Missing → defaults; corrupt → moved aside, defaults.
        const data = readJsonFile(this.filePath, 'PreferencesStore');
        this.preferences = data && typeof data === 'object' && !Array.isArray(data)
            ? normalizePreferences({ ...DEFAULT_PREFERENCES, ...(data as Record<string, unknown>) })
            : { ...DEFAULT_PREFERENCES };
    }

    save(): void {
        writeFileAtomic(this.filePath, JSON.stringify(this.preferences, null, 2));
    }

    /** Defensive copy so callers cannot mutate internal state. */
    get(): Preferences {
        return { ...this.preferences };
    }

    /** Merge a partial patch, normalize, persist, and return the new state. */
    set(patch: Partial<Preferences>): Preferences {
        this.preferences = normalizePreferences({ ...this.preferences, ...patch });
        this.save();
        return this.get();
    }

    clearServerBinaryPath(): Preferences {
        const next: Preferences = { schemaVersion: 1 };
        // Preserve any other future fields (none today). We widen to an
        // indexed record just for this copy step — `Preferences` is a
        // sealed shape, but when a newer schema version adds fields we
        // want to carry them through unchanged.
        const sink = next as Preferences & Record<string, unknown>;
        for (const [key, value] of Object.entries(this.preferences)) {
            if (key === 'serverBinaryPath' || key === 'schemaVersion') continue;
            sink[key] = value;
        }
        this.preferences = next;
        this.save();
        return this.get();
    }
}
