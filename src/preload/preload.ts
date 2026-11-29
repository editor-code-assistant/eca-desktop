import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { Preferences } from '../main/preferences-store';

// IPC payloads are intentionally typed as `unknown` at this boundary:
// each renderer that consumes a callback re-declares `window.ecaDesktop`
// with the precise message shape it expects (see e.g. shell/api.ts).
// Keeping preload loose avoids forcing every event
// into a single union type.
type MessageCallback = (message: unknown) => void;
type VoidCallback = () => void;

// Read dev-mode flags forwarded by the main process via
// `webPreferences.additionalArguments` (see createWindow in main.ts).
// These let the renderer (specifically `index-bootstrap.ts`) decide
// whether to source the React bundle from the Vite dev server (HMR)
// or the local `eca-webview/dist` build.
function readArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const arg = process.argv.find((a) => a.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : undefined;
}
const isDev = readArg('eca-is-dev') === '1';
const webviewDevUrl = readArg('eca-webview-url') ?? 'http://localhost:5173';

// Server message listeners
const listeners: MessageCallback[] = [];
ipcRenderer.on('server-message', (_event, message) => {
    listeners.forEach(cb => cb(message));
});

// Sidebar: chat list update listeners
const chatListListeners: MessageCallback[] = [];
ipcRenderer.on('chat-list-update', (_event, data) => {
    chatListListeners.forEach(cb => cb(data));
});

// Sidebar: toggle listeners
const sidebarToggleListeners: VoidCallback[] = [];
ipcRenderer.on('sidebar-toggle', () => {
    sidebarToggleListeners.forEach(cb => cb());
});

// Chat navigation (Next/Prev/Jump-to-N) — computed by the sidebar based on
// its authoritative chat list, then dispatched back via `selectChat`.
type ChatNavigatePayload = { direction: 'next' | 'prev' | 'index'; index?: number };
const chatNavigateListeners: ((data: ChatNavigatePayload) => void)[] = [];
ipcRenderer.on('chat-navigate', (_event, data: ChatNavigatePayload) => {
    chatNavigateListeners.forEach(cb => cb(data));
});

// Trigger the native "Open Workspace Folder" dialog from the menu. Routed
// through the renderer so it reuses its add-workspace flow.
const triggerCreateSessionListeners: VoidCallback[] = [];
ipcRenderer.on('trigger-create-session', () => {
    triggerCreateSessionListeners.forEach(cb => cb());
});

// Menu items handled by the renderer shell (palette, find, new chat,
// shortcuts…): `{ command: string }`.
const shellCommandListeners: MessageCallback[] = [];
ipcRenderer.on('shell-command', (_event, data) => {
    shellCommandListeners.forEach(cb => cb(data));
});

// Notifications (main/notifications.ts): in-app toasts, and clicks on OS notifications.
const appNotificationListeners: MessageCallback[] = [];
ipcRenderer.on('app-notification', (_event, data) => {
    appNotificationListeners.forEach(cb => cb(data));
});
const notificationClickListeners: MessageCallback[] = [];
ipcRenderer.on('notification-click', (_event, data) => {
    notificationClickListeners.forEach(cb => cb(data));
});

// User themes folder changed (main/themes.ts).
const themesUpdatedListeners: MessageCallback[] = [];
ipcRenderer.on('themes-updated', (_event, data) => {
    themesUpdatedListeners.forEach(cb => cb(data));
});

// First-run setup: the bootstrap server's status and provider updates.
const onboardingStatusListeners: MessageCallback[] = [];
ipcRenderer.on('onboarding-status', (_event, data) => {
    onboardingStatusListeners.forEach(cb => cb(data));
});
const onboardingProvidersListeners: MessageCallback[] = [];
ipcRenderer.on('onboarding-providers', (_event, data) => {
    onboardingProvidersListeners.forEach(cb => cb(data));
});

// Workspaces: sidebar snapshot (status, progress, errors…) and one-off
// events (e.g. a workspace put to sleep automatically).
const workspaceListListeners: MessageCallback[] = [];
ipcRenderer.on('workspace-list-update', (_event, data) => {
    workspaceListListeners.forEach(cb => cb(data));
});
const workspaceEventListeners: MessageCallback[] = [];
ipcRenderer.on('workspace-event', (_event, data) => {
    workspaceEventListeners.forEach(cb => cb(data));
});

// Sidebar footer: connected providers + default model of the active workspace.
const providerSummaryListeners: MessageCallback[] = [];
ipcRenderer.on('provider-summary', (_event, data) => {
    providerSummaryListeners.forEach(cb => cb(data));
});

function removeFrom<T>(list: T[], item: T): void {
    const index = list.indexOf(item);
    if (index !== -1) list.splice(index, 1);
}

// Session: welcome data listeners
const welcomeDataListeners: MessageCallback[] = [];
ipcRenderer.on('welcome-data', (_event, data) => {
    welcomeDataListeners.forEach(cb => cb(data));
});

// Preferences: update listeners
const preferencesUpdatedListeners: MessageCallback[] = [];
ipcRenderer.on('preferences-updated', (_event, data) => {
    preferencesUpdatedListeners.forEach(cb => cb(data));
});

// Sidebar: collapse state listeners
const sidebarCollapseListeners: MessageCallback[] = [];
ipcRenderer.on('sidebar-collapse-changed', (_event, data) => {
    sidebarCollapseListeners.forEach(cb => cb(data));
});

// Expose API to the renderer via contextBridge
contextBridge.exposeInMainWorld('ecaDesktop', {
    // ── Server message transport ──
    send: (message: unknown) => {
        // Defense-in-depth: the renderer is expected to pass a tagged
        // envelope `{ type: string, ... }` through this channel. Reject
        // anything without a string `type` so a compromised/buggy script
        // cannot forward arbitrary blobs to the main process. The main
        // router does its own shape validation; this is a belt-and-braces
        // guard at the IPC boundary.
        const type = (message as { type?: unknown } | null | undefined)?.type;
        if (typeof type !== 'string') {
            throw new Error('ecaDesktop.send: message.type must be a string');
        }
        ipcRenderer.send('webview-message', message);
    },
    onMessage: (callback: MessageCallback) => {
        listeners.push(callback);
    },
    removeMessageListener: (callback: MessageCallback) => {
        const index = listeners.indexOf(callback);
        if (index !== -1) {
            listeners.splice(index, 1);
        }
    },
    platform: process.platform,

    // ── Dev-mode metadata (forwarded from main via additionalArguments) ──
    // Consumed by `src/renderer/index-bootstrap.ts` to decide where to
    // source the React bundle (Vite dev URL vs local dist).
    isDev,
    webviewDevUrl,

    // ── Sidebar: chat list ──
    onChatListUpdate: (callback: MessageCallback) => {
        chatListListeners.push(callback);
    },
    onSidebarToggle: (callback: VoidCallback) => {
        sidebarToggleListeners.push(callback);
    },
    removeChatListListener: (callback: MessageCallback) => {
        const index = chatListListeners.indexOf(callback);
        if (index !== -1) {
            chatListListeners.splice(index, 1);
        }
    },
    removeSidebarToggleListener: (callback: VoidCallback) => {
        const index = sidebarToggleListeners.indexOf(callback);
        if (index !== -1) {
            sidebarToggleListeners.splice(index, 1);
        }
    },
    // ── Chat navigation (Next/Prev/Jump-to-N) from the menu ──
    onChatNavigate: (callback: (data: ChatNavigatePayload) => void) => {
        chatNavigateListeners.push(callback);
    },
    removeChatNavigateListener: (callback: (data: ChatNavigatePayload) => void) => {
        const index = chatNavigateListeners.indexOf(callback);
        if (index !== -1) chatNavigateListeners.splice(index, 1);
    },
    // ── "New Session" menu item → open-folder dialog ──
    onTriggerCreateSession: (callback: VoidCallback) => {
        triggerCreateSessionListeners.push(callback);
    },
    removeTriggerCreateSessionListener: (callback: VoidCallback) => {
        const index = triggerCreateSessionListeners.indexOf(callback);
        if (index !== -1) triggerCreateSessionListeners.splice(index, 1);
    },
    // ── Menu commands handled by the renderer shell ──
    onShellCommand: (callback: MessageCallback) => {
        shellCommandListeners.push(callback);
    },
    selectChat: (chatId: string) => {
        ipcRenderer.send('chat-select', chatId);
    },
    newChat: (sessionId?: string) => {
        ipcRenderer.send('chat-new', sessionId ? { sessionId } : undefined);
    },
    /** Delete a chat; with `delayMs`, only after an undo window (see cancelDeleteChat). */
    deleteChat: (chatId: string, delayMs?: number) => {
        ipcRenderer.send('chat-delete', delayMs && delayMs > 0 ? { chatId, delayMs } : chatId);
    },
    cancelDeleteChat: (chatId: string) => {
        ipcRenderer.send('chat-cancel-delete', { chatId });
    },
    /** Rename a chat (persisted by the server via `chat/update`). */
    renameChat: (chatId: string, title: string) => {
        ipcRenderer.send('chat-rename', { chatId, title });
    },
    setChatPinned: (chatId: string, pinned: boolean) => {
        ipcRenderer.send('chat-set-pinned', { chatId, pinned });
    },
    setChatArchived: (chatId: string, archived: boolean) => {
        ipcRenderer.send('chat-set-archived', { chatId, archived });
    },

    // ── Workspaces ──
    /** Open a folder as a workspace (folder picker when `uri` is omitted). */
    addWorkspace: (uri?: string) => {
        ipcRenderer.send('workspace-add', { uri });
    },
    activateWorkspace: (id: string) => {
        ipcRenderer.send('workspace-activate', { id });
    },
    wakeWorkspace: (id: string) => {
        ipcRenderer.send('workspace-wake', { id });
    },
    sleepWorkspace: (id: string) => {
        ipcRenderer.send('workspace-sleep', { id });
    },
    restartWorkspace: (id: string) => {
        ipcRenderer.send('workspace-restart', { id });
    },
    removeWorkspace: (id: string) => {
        ipcRenderer.send('workspace-remove', { id });
    },
    revealWorkspace: (id: string) => {
        ipcRenderer.send('workspace-reveal', { id });
    },
    copyWorkspacePath: (id: string) => {
        ipcRenderer.send('workspace-copy-path', { id });
    },
    openWorkspaceConfig: (id: string) => {
        ipcRenderer.send('workspace-open-config', { id });
    },
    setWorkspaceExpanded: (id: string, expanded: boolean) => {
        ipcRenderer.send('workspace-set-expanded', { id, expanded });
    },
    moveWorkspace: (id: string, toIndex: number) => {
        ipcRenderer.send('workspace-move', { id, toIndex });
    },
    onWorkspaceListUpdate: (callback: MessageCallback) => {
        workspaceListListeners.push(callback);
    },
    removeWorkspaceListListener: (callback: MessageCallback) => {
        removeFrom(workspaceListListeners, callback);
    },
    onWorkspaceEvent: (callback: MessageCallback) => {
        workspaceEventListeners.push(callback);
    },
    removeWorkspaceEventListener: (callback: MessageCallback) => {
        removeFrom(workspaceEventListeners, callback);
    },
    onProviderSummary: (callback: MessageCallback) => {
        providerSummaryListeners.push(callback);
    },
    removeProviderSummaryListener: (callback: MessageCallback) => {
        removeFrom(providerSummaryListeners, callback);
    },
    /** Filesystem path of a dropped File (sandboxed renderers can't read File.path). */
    pathForFile: (file: File): string => {
        try {
            return webUtils.getPathForFile(file);
        } catch {
            return '';
        }
    },

    // ── Recent folders (empty state, palette, onboarding) ──
    onWelcomeData: (callback: MessageCallback) => {
        welcomeDataListeners.push(callback);
    },
    removeWelcomeDataListener: (callback: MessageCallback) => {
        const index = welcomeDataListeners.indexOf(callback);
        if (index !== -1) welcomeDataListeners.splice(index, 1);
    },

    // ── Sidebar collapse ──
    toggleSidebar: () => {
        ipcRenderer.send('sidebar-collapse-toggle');
    },
    onSidebarCollapseChanged: (callback: MessageCallback) => {
        sidebarCollapseListeners.push(callback);
    },
    removeSidebarCollapseListener: (callback: MessageCallback) => {
        const index = sidebarCollapseListeners.indexOf(callback);
        if (index !== -1) sidebarCollapseListeners.splice(index, 1);
    },

    // ── Input dialog (editor/readInput modal window) ──
    getInputDialogConfig: () => ipcRenderer.invoke('input-dialog:get-config'),
    submitInputDialog: (value: string | null) => {
        ipcRenderer.send('input-dialog:submit', value);
    },

    // ── Preferences (request/response via invoke/handle) ──
    getPreferences: () => ipcRenderer.invoke('preferences:get'),
    setPreferences: (patch: Partial<Preferences>) => ipcRenderer.invoke('preferences:set', patch),
    pickServerBinary: () => ipcRenderer.invoke('preferences:pick-binary'),
    /** `{ version, electron, platform }` for Settings › About. */
    getAppInfo: () => ipcRenderer.invoke('app:info'),

    // ── Notifications ──
    onAppNotification: (callback: MessageCallback) => { appNotificationListeners.push(callback); },
    onNotificationClick: (callback: MessageCallback) => { notificationClickListeners.push(callback); },

    // ── User themes (~/.config/eca-desktop/themes) ──
    themes: {
        list: () => ipcRenderer.invoke('themes:list'),
        openFolder: () => ipcRenderer.invoke('themes:open-folder'),
        import: () => ipcRenderer.invoke('themes:import'),
        onUpdated: (callback: MessageCallback) => { themesUpdatedListeners.push(callback); },
    },

    // ── First-run setup (bootstrap ECA server, see main/onboarding.ts) ──
    onboarding: {
        start: () => ipcRenderer.invoke('onboarding:start'),
        stop: () => ipcRenderer.invoke('onboarding:stop'),
        status: () => ipcRenderer.invoke('onboarding:status'),
        listProviders: () => ipcRenderer.invoke('onboarding:providers'),
        login: (provider: string, method?: string) => ipcRenderer.invoke('onboarding:login', { provider, method }),
        loginInput: (provider: string, data: Record<string, string>) =>
            ipcRenderer.invoke('onboarding:login-input', { provider, data }),
        openUrl: (url: string) => ipcRenderer.invoke('onboarding:open-url', { url }),
        /** Git repositories in the usual code folders, for the first workspace. */
        suggestFolders: () => ipcRenderer.invoke('onboarding:suggest-folders'),
        onStatus: (callback: MessageCallback) => { onboardingStatusListeners.push(callback); },
        onProviders: (callback: MessageCallback) => { onboardingProvidersListeners.push(callback); },
    },
    onPreferencesUpdated: (callback: MessageCallback) => {
        preferencesUpdatedListeners.push(callback);
    },
    removePreferencesUpdatedListener: (callback: MessageCallback) => {
        const index = preferencesUpdatedListeners.indexOf(callback);
        if (index !== -1) preferencesUpdatedListeners.splice(index, 1);
    },
});
