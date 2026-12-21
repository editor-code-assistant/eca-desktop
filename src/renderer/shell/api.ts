// ============================================================
// Shell — typed view of the preload API (window.ecaDesktop)
// ============================================================
//
// Local cast instead of `declare global`: every renderer entry point
// declares the ecaDesktop shape it needs, and conflicting global
// declarations would collide in the shared tsc program.

export type WorkspaceStatus = 'sleeping' | 'starting' | 'running' | 'failed';

export interface StartupProgress {
    label: string;
    /** Current init step (1-based) and step count; both 0 while unknown. */
    n: number;
    total: number;
    /** Getting the binary (check, download, verify, install), spawning, initializing. */
    phase?: 'update-check' | 'download' | 'verify' | 'install' | 'spawn' | 'init';
    /** While the server binary downloads: bytes received / expected (total 0 = unknown). */
    download?: { received: number; total: number };
}

export interface WorkspaceInfo {
    id: string;
    uri: string;
    name: string;
    path: string;
    status: WorkspaceStatus;
    serverStatus: string;
    expanded: boolean;
    lastActive?: number;
    progress?: StartupProgress | null;
    error?: { title: string; detail: string } | null;
    serverVersion?: string;
}

export interface WorkspaceListUpdate {
    workspaces: WorkspaceInfo[];
    activeWorkspaceId: string | null;
}

export interface ChatEntry {
    id: string;
    title: string;
    status: string;
    workspaceFolderName: string;
    workspaceId?: string;
    updatedAt?: number;
    unread?: boolean;
    pinned?: boolean;
    archived?: boolean;
    messageCount?: number;
    model?: string;
}

export interface ChatListUpdate {
    entries: ChatEntry[];
    selectedId: string | null;
    activeWorkspaceFolderName: string | null;
    activeWorkspaceId?: string | null;
}

export interface RecentWorkspace {
    uri: string;
    name: string;
    lastOpened: number;
    displayPath?: string;
    chatCount?: number;
    inSidebar?: boolean;
}

export interface ProviderSummary {
    providers: Array<{ id: string; label: string; status: string }>;
    defaultModel: string | null;
}

export type WorkspaceEvent =
    | { type: 'auto-slept'; workspaceId: string; name: string; reason: 'idle' | 'limit' }
    /** A folder given to `addWorkspace` (dropped, recent…) can't be opened. */
    | { type: 'add-failed'; path: string; reason: 'not-found' | 'not-a-folder' }
    /** Its server is starting and got more requests than it holds: some were dropped. */
    | { type: 'queue-full'; workspaceId: string; name: string; dropped?: string };

export interface ShellPreferences {
    /** `dark` | `light` | `system` | `custom:<id>` (a user theme). */
    theme?: string;
    accent?: string;
    uiFont?: string;
    codeFont?: string;
    chatWidth?: 'auto' | 'comfortable' | 'wide' | 'full';
    growChatText?: boolean;
    sidePanel?: 'auto' | 'open' | 'closed';
    sidePanelWidth?: number;
    density?: 'comfortable' | 'compact';
    notifyFinished?: boolean;
    notifyApproval?: boolean;
    systemNotifications?: boolean;
    sidebarCollapsed?: boolean;
    deleteMode?: 'undo' | 'confirm';
    /** What Enter does while ECA works (the chat reads it). */
    enterWhileWorking?: 'steer' | 'queue';
    /** How files named in the chat open (the chat reads it). */
    openFilesWith?: 'system' | 'vscode' | 'cursor' | 'zed' | 'custom';
    openFilesCommand?: string;
    /** Animations: follow reduced motion, or force it. */
    motion?: 'system' | 'reduce' | 'full';
    workspaceSort?: 'manual' | 'name' | 'recent';
    hideSleepingWorkspaces?: boolean;
    startupRestore?: 'restore' | 'restore-new' | 'empty';
    autoSleepMinutes?: number;
    maxAwakeWorkspaces?: number;
    serverBinaryPath?: string;
    resolveShellEnv?: boolean;
    shellEnvResolutionTimeoutMs?: number;
    /** Send the app's PID on `initialize`, so the server exits with it. Unset = on. */
    sendProcessId?: boolean;
    /** The first-run setup was finished or skipped. */
    onboardingCompleted?: boolean;
    [key: string]: unknown;
}

export interface AppInfo {
    version: string;
    electron?: string;
    platform?: string;
}

export interface ChatNavigatePayload {
    direction: 'next' | 'prev' | 'index';
    index?: number;
}

// ── First-run setup (main/onboarding.ts) ──

export interface OnboardingStatus {
    /** `idle` until started; then the bootstrap server's status. */
    status: 'idle' | 'starting' | 'initializing' | 'running' | 'failed' | 'stopped';
    progress: StartupProgress | null;
    version: string | null;
    error: string | null;
    /** A user-provided server binary, when one is set. */
    customBinary: string | null;
}

export type ProviderAuthStatus = 'authenticated' | 'expiring' | 'expired' | 'unauthenticated' | 'local' | 'not-running';

/** A provider as the ECA server describes it (`providers/list`, `providers/updated`). */
export interface ProviderInfo {
    id: string;
    label?: string;
    configured: boolean;
    auth: {
        status: ProviderAuthStatus;
        type?: 'oauth' | 'api-key';
        source?: 'config' | 'login' | 'env';
        mode?: string;
        expiresAt?: number;
        envVar?: string;
    };
    login?: { methods: Array<{ key: string; label: string }> };
    models?: unknown[];
}

export interface LoginField {
    key: string;
    label: string;
    type: 'secret' | 'text';
}

/** Next step of a provider login (`providers/login`). */
export type LoginAction =
    | { action: 'choose-method'; methods: Array<{ key: string; label: string }> }
    | { action: 'authorize'; url: string; message: string; fields?: LoginField[] }
    | { action: 'device-code'; url: string; code: string; message: string }
    | { action: 'input'; fields: LoginField[] }
    | { action: 'done' };

/** Requests to the bootstrap server answer `{ error }` when they fail. */
export interface RequestError {
    error: { code?: string; message?: string };
}

export interface FolderSuggestion {
    uri: string;
    name: string;
    path: string;
    note: string;
    lastUsed: number;
}

export interface OnboardingApi {
    start: () => Promise<OnboardingStatus>;
    stop: () => Promise<void>;
    status: () => Promise<OnboardingStatus>;
    listProviders: () => Promise<{ providers?: ProviderInfo[] } | RequestError>;
    login: (provider: string, method?: string) => Promise<LoginAction | RequestError>;
    loginInput: (provider: string, data: Record<string, string>) => Promise<unknown>;
    openUrl: (url: string) => Promise<void>;
    suggestFolders: () => Promise<FolderSuggestion[]>;
    onStatus: (cb: Listener<OnboardingStatus>) => void;
    onProviders: (cb: Listener<ProviderInfo>) => void;
}

// ── Notifications (main/notifications.ts) ──

export interface AppNotification {
    /**
     * `missing`: a chat the user opened no longer exists on the server;
     * `message`: something the server asks to show (config errors, warnings…).
     */
    kind: 'finished' | 'approval' | 'crashed' | 'missing' | 'message';
    workspaceId: string;
    workspaceName: string;
    chatId?: string;
    chatTitle?: string;
    detail?: string;
    level?: 'error' | 'warning' | 'info';
}

// ── User themes (main/themes.ts) ──

export interface UserThemeInfo {
    id: string;
    name: string;
    base: 'dark' | 'light';
    file: string;
    vars: Record<string, string>;
    preview: { background: string; sidebar: string; line: string; foreground: string; accent: string };
    /** The file can't be used at all. */
    error?: string;
    /** Keys that were ignored (the rest applies). */
    warnings?: string[];
}

export interface ThemesUpdate {
    dir: string;
    themes: UserThemeInfo[];
}

export interface ThemesApi {
    list: () => Promise<ThemesUpdate>;
    openFolder: () => Promise<{ ok: boolean; dir?: string; error?: string }>;
    import: () => Promise<{ ok: boolean; id?: string; name?: string; error?: string; warnings?: string[]; canceled?: boolean }>;
    onUpdated: (cb: (data: ThemesUpdate) => void) => void;
}

/** Menu items handled by the shell (see menu.ts). */
export type ShellCommand =
    | 'newChat' | 'palette' | 'find' | 'shortcuts' | 'renameChat' | 'clearChat' | 'toggleSidebar' | 'settings'
    | 'onboarding';

type Listener<T> = (data: T) => void;

export interface ShellApi {
    platform: string;
    send: (message: unknown) => void;

    // Chats
    onChatListUpdate: (cb: Listener<ChatListUpdate>) => void;
    selectChat: (chatId: string) => void;
    newChat: (sessionId?: string) => void;
    deleteChat: (chatId: string, delayMs?: number) => void;
    cancelDeleteChat: (chatId: string) => void;
    renameChat: (chatId: string, title: string) => void;
    setChatPinned: (chatId: string, pinned: boolean) => void;
    setChatArchived: (chatId: string, archived: boolean) => void;
    onChatNavigate: (cb: Listener<ChatNavigatePayload>) => void;

    // Workspaces
    addWorkspace: (uri?: string) => void;
    activateWorkspace: (id: string) => void;
    wakeWorkspace: (id: string) => void;
    sleepWorkspace: (id: string) => void;
    restartWorkspace: (id: string) => void;
    removeWorkspace: (id: string) => void;
    revealWorkspace: (id: string) => void;
    copyWorkspacePath: (id: string) => void;
    openWorkspaceConfig: (id: string) => void;
    setWorkspaceExpanded: (id: string, expanded: boolean) => void;
    moveWorkspace: (id: string, toIndex: number) => void;
    onWorkspaceListUpdate: (cb: Listener<WorkspaceListUpdate>) => void;
    onWorkspaceEvent: (cb: Listener<WorkspaceEvent>) => void;
    onTriggerCreateSession: (cb: () => void) => void;
    onShellCommand: (cb: Listener<{ command: ShellCommand }>) => void;
    onWelcomeData: (cb: Listener<{ recentWorkspaces: RecentWorkspace[] }>) => void;
    onProviderSummary: (cb: Listener<ProviderSummary>) => void;
    pathForFile: (file: File) => string;

    // Sidebar chrome
    toggleSidebar: () => void;
    onSidebarToggle: (cb: () => void) => void;
    onSidebarCollapseChanged: (cb: Listener<{ collapsed: boolean }>) => void;

    // Preferences
    getPreferences: () => Promise<ShellPreferences>;
    setPreferences: (patch: Partial<ShellPreferences>) => Promise<{ ok: boolean; error?: string }>;
    onPreferencesUpdated: (cb: Listener<ShellPreferences>) => void;
    pickServerBinary: () => Promise<string | null>;
    getAppInfo: () => Promise<AppInfo>;

    // Notifications
    onAppNotification: (cb: Listener<AppNotification>) => void;
    onNotificationClick: (cb: Listener<AppNotification>) => void;

    // User themes
    themes: ThemesApi;

    // First-run setup
    onboarding: OnboardingApi;
}

export const api: ShellApi | undefined = (window as unknown as { ecaDesktop?: ShellApi }).ecaDesktop;

/** Send a message to the embedded eca-webview (same channel the host uses). */
export function postToWebview(type: string, data: unknown = {}): void {
    window.postMessage({ type, data }, '*');
}

/** Open a webview route, e.g. Settings (optionally on a given tab). */
export function openWebviewRoute(path: string, state?: unknown): void {
    postToWebview('navigateTo', state === undefined ? { path } : { path, state });
}
