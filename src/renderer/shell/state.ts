// ============================================================
// Shell — state (mirrors main + local UI state)
// ============================================================

import type {
    AppInfo, ChatEntry, ChatListUpdate, ProviderSummary, RecentWorkspace, ShellPreferences, UserThemeInfo,
    WorkspaceInfo, WorkspaceListUpdate,
} from './api';

/** Sentinel id main uses for the "New chat" placeholder (see chat-state.ts). */
export const PENDING_CHAT_ID = '__pending_new_chat__';

export type ChatStatus = 'idle' | 'running' | 'approval';

export interface Chat {
    id: string;
    wsId: string;
    title: string;
    status: ChatStatus;
    updatedAt: number;
    unread: boolean;
    pinned: boolean;
    archived: boolean;
    /** The "New chat" placeholder (nothing sent yet). */
    draft: boolean;
    messageCount?: number;
    model?: string;
}

export interface ShellState {
    workspaces: WorkspaceInfo[];
    activeWorkspaceId: string | null;
    chats: Chat[];
    selectedChatId: string | null;
    recents: RecentWorkspace[];
    providers: ProviderSummary | null;
    prefs: ShellPreferences;
    appInfo: AppInfo | null;
    /** User themes (~/.config/eca-desktop/themes) and where they live. */
    themes: UserThemeInfo[];
    themesDir: string;
    /** Updates received from main (the sidebar renders a skeleton until then). */
    loaded: { workspaces: boolean; chats: boolean; recents: boolean; prefs: boolean };
    /** The webview shows Settings (shown even without any workspace). */
    settingsOpen: boolean;

    // ── Local UI state ──
    collapsed: boolean;
    drawerOpen: boolean;
    showAll: Record<string, boolean>;
    showArchived: Record<string, boolean>;
    renaming: { chatId: string; value: string } | null;
    /** Row whose menu is open (`ws:<id>` / `chat:<id>`), highlighted meanwhile. */
    menuFor: string | null;
    /** Renames sent to main, shown until main's list catches up. */
    titleOverrides: Record<string, string>;
}

const PROVIDER_CACHE_KEY = 'eca-shell-provider-summary';

function loadCachedProviders(): ProviderSummary | null {
    try {
        const raw = localStorage.getItem(PROVIDER_CACHE_KEY);
        return raw ? (JSON.parse(raw) as ProviderSummary) : null;
    } catch {
        return null;
    }
}

export const S: ShellState = {
    workspaces: [],
    activeWorkspaceId: null,
    chats: [],
    selectedChatId: null,
    recents: [],
    providers: loadCachedProviders(),
    prefs: {},
    appInfo: null,
    themes: [],
    themesDir: '',
    loaded: { workspaces: false, chats: false, recents: false, prefs: false },
    settingsOpen: false,
    collapsed: false,
    drawerOpen: false,
    showAll: {},
    showArchived: {},
    renaming: null,
    menuFor: null,
    titleOverrides: {},
};

function chatStatusOf(raw: string): ChatStatus {
    if (raw === 'waiting-approval') return 'approval';
    if (raw === 'running' || raw === 'generating' || raw === 'stopping' || raw === 'busy') return 'running';
    return 'idle';
}

function toChat(e: ChatEntry, fallbackWsId: string | null): Chat {
    const draft = e.id === PENDING_CHAT_ID;
    const override = S.titleOverrides[e.id];
    if (override !== undefined && override === e.title) Reflect.deleteProperty(S.titleOverrides, e.id);
    return {
        id: e.id,
        wsId: e.workspaceId ?? fallbackWsId ?? '',
        title: draft ? 'New chat' : (S.titleOverrides[e.id] ?? (e.title || 'New chat')),
        status: chatStatusOf(e.status),
        // Unknown dates sort last and show no relative time.
        updatedAt: e.updatedAt ?? 0,
        unread: !!e.unread,
        pinned: !!e.pinned,
        archived: !!e.archived,
        draft,
        ...(e.messageCount !== undefined ? { messageCount: e.messageCount } : {}),
        ...(e.model !== undefined ? { model: e.model } : {}),
    };
}

export function applyChatList(update: ChatListUpdate): void {
    const fallbackWs = update.activeWorkspaceId ?? S.activeWorkspaceId;
    S.chats = (update.entries ?? []).map((e) => toChat(e, fallbackWs));
    S.selectedChatId = update.selectedId;
    if (update.activeWorkspaceId !== undefined) S.activeWorkspaceId = update.activeWorkspaceId;
    S.loaded.chats = true;
}

export function applyWorkspaceList(update: WorkspaceListUpdate): void {
    S.workspaces = update.workspaces ?? [];
    S.activeWorkspaceId = update.activeWorkspaceId;
    S.loaded.workspaces = true;
}

export function applyProviders(summary: ProviderSummary): void {
    S.providers = summary;
    try {
        localStorage.setItem(PROVIDER_CACHE_KEY, JSON.stringify(summary));
    } catch { /* storage unavailable */ }
}

// ── Lookups ──

export const wsById = (id: string | null | undefined): WorkspaceInfo | undefined =>
    id ? S.workspaces.find((w) => w.id === id) : undefined;

export const chatById = (id: string | null | undefined): Chat | undefined =>
    id ? S.chats.find((c) => c.id === id) : undefined;

export const chatsOf = (wsId: string): Chat[] => S.chats.filter((c) => c.wsId === wsId);

export function currentChat(): Chat | undefined {
    return chatById(S.selectedChatId);
}

/** The workspace the user is in: the active one, else the first. */
export function currentWs(): WorkspaceInfo | undefined {
    return wsById(S.activeWorkspaceId) ?? S.workspaces[0];
}

/** Sidebar order inside a workspace: the draft first, then most recent. */
export function chatSort(a: Chat, b: Chat): number {
    if (a.draft !== b.draft) return a.draft ? -1 : 1;
    return b.updatedAt - a.updatedAt;
}

export function isConnectedStatus(status: string): boolean {
    return status === 'authenticated' || status === 'expiring' || status === 'local';
}
