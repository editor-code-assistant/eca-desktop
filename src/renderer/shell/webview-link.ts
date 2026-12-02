// ============================================================
// Shell ⇄ eca-webview in-page link
// ============================================================
//
// The webview's desktop chrome (top bar, new-chat screen, composer
// pickers) lives in the same document as the shell, so the two talk
// through window CustomEvents instead of IPC:
//
//   shell → webview
//     eca-desktop:state        DesktopState (workspaces, chats, selection)
//     eca-desktop:menu-result  { requestId, id | null } for a `menu` action
//     eca-desktop:confirm-result { requestId, result: ok | cancel | alt } for a `confirm` action
//     eca-desktop:rename-top   { chatId } start renaming in the top bar
//   webview → shell
//     eca-desktop:request-state  (webview mounted, wants the state)
//     eca-desktop:action         { type, ...data }, see handleAction
//
// Mirror of eca-webview/src/desktop/link.ts — keep both in sync.

import { api } from './api';
import type { ShellPreferences } from './api';
import { esc, getPlatform } from './dom';
import { icon } from './icons';
import type { IconName } from './icons';
import { S, chatById, currentWs } from './state';
import {
    addWorkspace, chatMenuItems, clearCurrentChat, exportChat, helpHooks, newChatIn, newChatInCurrent, openChat, openLogs,
    removeWorkspace, sidebarHooks, sleepIdle, sleepWorkspace, startRename, toggleSidebar,
} from './sidebar';
import type { AnchorRect, MenuAnchor, MenuItem } from './ui';
import { closeMenu, confirmDialog, openMenu, soon, toast } from './ui';

export interface DesktopState {
    platform: string;
    appVersion: string | null;
    activeWorkspaceId: string | null;
    selectedId: string | null;
    /** App preferences (Settings › General / Appearance / Server). */
    prefs: ShellPreferences;
    /** Recent folders (Settings › Workspaces lists the ones not in the sidebar). */
    recents: Array<{ uri: string; name: string; path: string; chatCount: number; inSidebar: boolean }>;
    /** User themes (Settings › Appearance) and their folder. */
    themes: Array<{
        id: string;
        name: string;
        base: 'dark' | 'light';
        preview: { background: string; sidebar: string; line: string; foreground: string; accent: string };
        error?: string;
    }>;
    themesDir: string;
    workspaces: Array<{
        id: string;
        name: string;
        path: string;
        status: string;
        progress: { label: string; n: number; total: number } | null;
        error: { title: string; detail: string } | null;
        serverVersion: string | null;
    }>;
    chats: Array<{
        id: string;
        workspaceId: string;
        title: string;
        status: string;
        updatedAt: number;
        pinned: boolean;
        archived: boolean;
        unread: boolean;
        draft: boolean;
        messageCount?: number;
        model?: string;
    }>;
}

interface MenuRequestItem {
    id?: string;
    label?: string;
    desc?: string;
    icon?: string;
    right?: string;
    kbd?: string;
    checked?: boolean;
    disabled?: boolean;
    danger?: boolean;
    header?: string;
    sep?: boolean;
    search?: string;
}

type ActionDetail = { type: string } & Record<string, unknown>;

/** Hooks for features installed later (find bar, onboarding). */
export const linkHooks: { find: () => void; replayOnboarding: () => void } = {
    find: () => {},
    replayOnboarding: () => {},
};

function buildState(): DesktopState {
    return {
        platform: getPlatform(),
        appVersion: S.appInfo?.version ?? null,
        activeWorkspaceId: S.activeWorkspaceId,
        selectedId: S.selectedChatId,
        prefs: S.prefs,
        recents: S.recents.map((r) => ({
            uri: r.uri,
            name: r.name,
            path: r.displayPath ?? r.uri,
            chatCount: r.chatCount ?? 0,
            inSidebar: !!r.inSidebar,
        })),
        themes: S.themes.map((t) => ({
            id: t.id,
            name: t.name,
            base: t.base,
            preview: t.preview,
            ...(t.error ? { error: t.error } : {}),
            ...(t.warnings?.length ? { warnings: t.warnings } : {}),
        })),
        themesDir: S.themesDir,
        workspaces: S.workspaces.map((w) => ({
            id: w.id,
            name: w.name,
            path: w.path,
            status: w.status,
            progress: w.progress ?? null,
            error: w.error ?? null,
            serverVersion: w.serverVersion ?? null,
        })),
        chats: S.chats.map((c) => ({
            id: c.id,
            workspaceId: c.wsId,
            title: c.title,
            status: c.status,
            updatedAt: c.updatedAt,
            pinned: c.pinned,
            archived: c.archived,
            unread: c.unread,
            draft: c.draft,
            ...(c.messageCount !== undefined ? { messageCount: c.messageCount } : {}),
            ...(c.model !== undefined ? { model: c.model } : {}),
        })),
    };
}

let lastSent = '';

/** Send the state to the webview when it changed (cheap to call after every update). */
export function broadcastState(force = false): void {
    const state = buildState();
    const json = JSON.stringify(state);
    if (!force && json === lastSent) return;
    lastSent = json;
    window.dispatchEvent(new CustomEvent('eca-desktop:state', { detail: state }));
}

function toAnchor(value: unknown): AnchorRect | null {
    const a = value as Partial<AnchorRect> | null;
    if (!a || ![a.left, a.top, a.right, a.bottom].every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
    return { left: a.left!, top: a.top!, right: a.right!, bottom: a.bottom! };
}

function sendMenuResult(requestId: unknown, id: string | null): void {
    window.dispatchEvent(new CustomEvent('eca-desktop:menu-result', { detail: { requestId, id } }));
}

/**
 * A confirmation the webview asks for (Rollback): title, text, the files
 * it touches, a caveat and an alternative ("Fork from here instead"),
 * all plain text the shell escapes. Answers `ok` / `cancel` / `alt`.
 */
function confirmFromWebview(detail: ActionDetail): void {
    const requestId = detail.requestId;
    let answered = false;
    const answer = (result: 'ok' | 'cancel' | 'alt') => {
        if (answered) return;
        answered = true;
        window.dispatchEvent(new CustomEvent('eca-desktop:confirm-result', { detail: { requestId, result } }));
    };
    const str = (v: unknown) => (typeof v === 'string' ? v : '');
    const files = Array.isArray(detail.files) ? detail.files as Array<Record<string, unknown>> : [];
    const fileRows = files.slice(0, 50).map((f) => `<div class="sh-cf-file"><span class="p">${esc(str(f.path))}</span>`
        + `<span class="add">+${Number(f.added) || 0}</span><span class="del">−${Number(f.removed) || 0}</span></div>`).join('');
    const rest = files.length - 50;
    const more = rest > 0 ? `<div class="sh-cf-file more">… and ${rest.toLocaleString()} more ${rest === 1 ? 'file' : 'files'}</div>` : '';
    const caveat = str(detail.caveat);
    const alt = str(detail.altLabel);
    const body = `<p class="sh-cf-text">${esc(str(detail.text))}</p>`
        + (fileRows ? `<div class="sh-cf-files">${fileRows}${more}</div>` : '')
        + (caveat ? `<div class="sh-cf-caveat">${icon('alert', 'sm')}<span>${esc(caveat)}</span></div>` : '')
        + (alt ? `<p class="sh-cf-alt">${esc(str(detail.altLead))} <button class="sh-link" data-act="confirmAlt">${esc(alt)}</button></p>` : '');
    confirmDialog({
        title: str(detail.title) || 'Are you sure?',
        body,
        confirmLabel: str(detail.confirmLabel) || 'Confirm',
        danger: detail.danger === true,
        onConfirm: () => answer('ok'),
        onClose: () => answer('cancel'),
        onAlt: alt ? () => answer('alt') : undefined,
    });
}

/** Workspace picker (breadcrumb / new-chat target). */
function workspaceMenu(anchor: MenuAnchor, mode: 'switch' | 'newChatIn'): void {
    const cur = currentWs();
    const items: MenuItem[] = [
        { header: mode === 'newChatIn' ? 'Start this chat in' : 'Switch workspace' },
        ...S.workspaces.map((w): MenuItem => ({
            label: w.name,
            desc: `${w.path} · ${({ running: 'Running', starting: 'Starting…', sleeping: 'Sleeping', failed: 'Failed' } as Record<string, string>)[w.status] ?? w.status}`,
            iconHtml: `<span class="rail-menu-ic"><span class="sh-dot ${({ running: 'ok', starting: 'warn pulse', sleeping: 'hollow', failed: 'danger' } as Record<string, string>)[w.status] ?? ''}"></span></span>`,
            checked: cur?.id === w.id,
            act: () => {
                if (mode === 'newChatIn') newChatIn(w.id);
                else api?.activateWorkspace(w.id);
            },
        })),
        { sep: true },
        { label: 'Open another folder…', icon: 'folderPlus', act: () => addWorkspace() },
    ];
    openMenu(anchor, items, { width: 320, search: S.workspaces.length > 6 ? 'Search workspaces…' : undefined });
}

/** The chat menu as opened from the top bar: rename happens there. */
function topChatMenu(anchor: MenuAnchor, chatId: string): void {
    const c = chatById(chatId);
    if (!c) return;
    const items = chatMenuItems(c).map((it): MenuItem => {
        if (it.id === 'rename') {
            return { ...it, act: () => window.dispatchEvent(new CustomEvent('eca-desktop:rename-top', { detail: { chatId } })) };
        }
        return it;
    });
    // Clearing the transcript is a webview action (keeps the chat).
    const exportIdx = items.findIndex((it) => it.id === 'export');
    items.splice(exportIdx + 1, 0, {
        label: 'Clear messages…', icon: 'x', kbd: 'Mod+Shift+K', disabled: c.draft,
        act: clearCurrentChat,
    });
    openMenu(anchor, items, { align: 'end', menuFor: `chat:${c.id}` });
}

function genericMenu(anchor: MenuAnchor, detail: ActionDetail): void {
    const requestId = detail.requestId;
    const reqItems = Array.isArray(detail.items) ? detail.items as MenuRequestItem[] : [];
    let picked = false;
    const items: MenuItem[] = reqItems.map((it): MenuItem => {
        if (it.sep) return { sep: true };
        if (it.header) return { header: it.header };
        return {
            label: it.label ?? '',
            desc: it.desc,
            icon: it.icon as IconName | undefined,
            right: it.right,
            kbd: it.kbd,
            checked: it.checked,
            disabled: it.disabled,
            danger: it.danger,
            search: it.search,
            act: () => {
                picked = true;
                sendMenuResult(requestId, it.id ?? it.label ?? null);
            },
        };
    });
    openMenu(anchor, items, {
        side: detail.side === 'bottom' ? 'bottom' : 'top',
        align: detail.align === 'end' ? 'end' : 'start',
        width: typeof detail.width === 'number' ? detail.width : undefined,
        search: typeof detail.search === 'string' ? detail.search : undefined,
        checks: !!detail.checks,
        // A picked item closes the menu before running its action: only
        // answer "dismissed" once that had its chance.
        onClose: () => queueMicrotask(() => {
            if (!picked) sendMenuResult(requestId, null);
        }),
    });
}

function handleAction(detail: ActionDetail): void {
    const anchor = toAnchor(detail.anchor);
    const wsId = typeof detail.workspaceId === 'string' ? detail.workspaceId : undefined;
    const chatId = typeof detail.chatId === 'string' ? detail.chatId : undefined;
    switch (detail.type) {
        case 'openPalette':
            sidebarHooks.openPalette(typeof detail.query === 'string' ? detail.query : undefined);
            break;
        case 'find':
            linkHooks.find();
            break;
        case 'toggleSidebar':
            toggleSidebar();
            break;
        case 'newChat':
            if (wsId) newChatIn(wsId);
            else newChatInCurrent();
            break;
        case 'openChat':
            // Not in the sidebar yet: a side question ("Open as a chat"),
            // which the main process lists once selected.
            if (chatId && chatById(chatId)) openChat(chatId);
            else if (chatId) api?.selectChat(chatId);
            break;
        case 'wsMenu':
            if (anchor) workspaceMenu(anchor, detail.mode === 'newChatIn' ? 'newChatIn' : 'switch');
            break;
        case 'chatMenu':
            if (anchor && chatId) topChatMenu(anchor, chatId);
            break;
        case 'menu':
            if (anchor) genericMenu(anchor, detail);
            else sendMenuResult(detail.requestId, null);
            break;
        case 'rename': {
            const c = chatById(chatId);
            const title = typeof detail.title === 'string' ? detail.title.replace(/\s+/g, ' ').trim() : '';
            if (c && title && title !== c.title) {
                c.title = title;
                S.titleOverrides[c.id] = title;
                api?.renameChat(c.id, title);
                broadcastState();
            }
            break;
        }
        case 'renameInSidebar':
            if (chatId) startRename(chatId);
            break;
        case 'export': {
            const c = chatById(chatId);
            if (c) exportChat(c);
            break;
        }
        case 'wake':
            if (wsId) api?.wakeWorkspace(wsId);
            break;
        case 'retry':
            if (wsId) api?.restartWorkspace(wsId);
            break;
        case 'openConfig':
            if (wsId) api?.openWorkspaceConfig(wsId);
            break;
        case 'logs':
            openLogs();
            break;
        case 'reveal':
            if (wsId) api?.revealWorkspace(wsId);
            break;
        case 'toast':
            toast({
                kind: (['ok', 'approval', 'danger', 'accent'] as const).find((k) => k === detail.kind) ?? '',
                icon: (typeof detail.icon === 'string' ? detail.icon : 'info') as IconName,
                title: String(detail.title ?? ''),
                text: typeof detail.text === 'string' ? detail.text : undefined,
                timeout: typeof detail.timeout === 'number' ? detail.timeout : 3000,
            });
            break;
        case 'confirm':
            confirmFromWebview(detail);
            break;
        case 'closeMenu':
            closeMenu();
            break;
        // ── Settings ──
        case 'settingsState':
            // The webview's Settings page mounted / unmounted: shown even
            // without any workspace (the empty state steps aside).
            S.settingsOpen = detail.open === true;
            soon('main');
            break;
        case 'setPreferences':
            if (detail.patch && typeof detail.patch === 'object') void savePreferences(detail.patch as Partial<ShellPreferences>);
            break;
        case 'pickServerBinary':
            void pickServerBinary();
            break;
        case 'workspaceOp':
            if (wsId) workspaceOp(wsId, String(detail.op));
            break;
        case 'addWorkspace':
            if (typeof detail.uri === 'string') api?.addWorkspace(detail.uri);
            else addWorkspace();
            break;
        case 'sleepIdle':
            sleepIdle();
            break;
        case 'restartAll':
            restartAllServers();
            break;
        case 'shortcuts':
            helpHooks.openShortcuts();
            break;
        case 'replayOnboarding':
            linkHooks.replayOnboarding();
            break;
        case 'openThemesFolder':
            void openThemesFolder();
            break;
        case 'importTheme':
            void importTheme();
            break;
        case 'openUrl':
            if (typeof detail.url === 'string' && /^https:\/\//.test(detail.url)) window.open(detail.url, '_blank');
            break;
        default:
            console.warn('[Shell] Unknown webview action:', detail.type);
    }
}

async function savePreferences(patch: Partial<ShellPreferences>): Promise<boolean> {
    if (!api) return false;
    try {
        const res = await api.setPreferences(patch);
        if (!res.ok) {
            toast({ kind: 'danger', icon: 'alertCircle', title: 'Setting not saved', text: res.error, timeout: 6000 });
            return false;
        }
        if ('serverBinaryPath' in patch && S.workspaces.some((w) => w.status === 'running' || w.status === 'starting')) {
            toast({
                icon: 'server',
                title: patch.serverBinaryPath ? 'Custom server binary set' : 'Back to the managed server',
                text: 'Running workspaces keep their current server until restarted.',
                actions: [{ label: 'Restart all', act: restartAllServers }],
                timeout: 7000,
            });
        }
        return true;
    } catch (err) {
        toast({ kind: 'danger', icon: 'alertCircle', title: 'Setting not saved', text: String(err), timeout: 6000 });
        return false;
    }
}

async function openThemesFolder(): Promise<void> {
    const res = await api?.themes?.openFolder();
    if (res && !res.ok) {
        toast({ kind: 'danger', icon: 'alertCircle', title: 'Couldn’t open the themes folder', text: res.error, timeout: 6000 });
    }
}

async function importTheme(): Promise<void> {
    const res = await api?.themes?.import();
    if (!res || res.canceled) return;
    if (!res.ok) {
        toast({ kind: 'danger', icon: 'alertCircle', title: 'Theme not imported', text: res.error, timeout: 7000 });
        return;
    }
    toast({
        kind: 'ok', icon: 'palette', title: `${res.name ?? 'Theme'} imported`,
        ...(res.warnings?.length ? { text: `Ignored: ${res.warnings.join(', ')}.` } : {}),
        timeout: res.warnings?.length ? 8000 : 5000,
        actions: res.id ? [{ label: 'Use it', act: () => { void savePreferences({ theme: res.id }); } }] : [],
    });
}

async function pickServerBinary(): Promise<void> {
    const path = await api?.pickServerBinary();
    if (path) await savePreferences({ serverBinaryPath: path });
}

function restartAllServers(): void {
    const awake = S.workspaces.filter((w) => w.status === 'running' || w.status === 'failed');
    awake.forEach((w) => api?.restartWorkspace(w.id));
    toast({
        icon: 'refresh',
        title: awake.length ? `Restarting ${awake.length} server${awake.length > 1 ? 's' : ''}…` : 'No running server to restart',
        timeout: 2500,
    });
}

function workspaceOp(wsId: string, op: string): void {
    const ws = S.workspaces.find((w) => w.id === wsId);
    if (!ws) return;
    switch (op) {
        case 'wake': api?.wakeWorkspace(ws.id); break;
        case 'sleep': sleepWorkspace(ws); break;
        case 'restart': api?.restartWorkspace(ws.id); break;
        case 'remove': removeWorkspace(ws); break;
        case 'reveal': api?.revealWorkspace(ws.id); break;
        case 'openConfig': api?.openWorkspaceConfig(ws.id); break;
        case 'activate': api?.activateWorkspace(ws.id); break;
    }
}

export function installWebviewLink(): void {
    window.addEventListener('eca-desktop:request-state', () => broadcastState(true));
    window.addEventListener('eca-desktop:action', (ev) => {
        const detail = (ev as CustomEvent<ActionDetail>).detail;
        if (detail && typeof detail.type === 'string') handleAction(detail);
    });
}



