// ============================================================
// Shell — sidebar: workspaces & chats
// ============================================================

import { api, openWebviewRoute, postToWebview } from './api';
import type { WorkspaceInfo } from './api';
import { $, $$, esc, fileManagerName, initials, kbd, relTime } from './dom';
import { icon, logo } from './icons';
import type { Chat } from './state';
import {
    PENDING_CHAT_ID, S, chatById, chatSort, chatsOf, currentChat, currentWs, isConnectedStatus, wsById,
} from './state';
import type { MenuItem } from './ui';
import {
    ACT, CTX, INPUT, KEYS, closeMenu, confirmDialog, focusAfterRender, onMenuForChange, openMenu,
    registerRenderer, soon, toast,
} from './ui';

const MAX_VISIBLE_CHATS = 5;
const UNDO_WINDOW_MS = 6000;
/** Below this width the sidebar is a drawer (matches theme.css / the webview's narrow header). */
export const NARROW_PX = 767;

/** Hook for the command palette (installed by palette.ts). */
export const sidebarHooks: { openPalette: (query?: string) => void } = {
    openPalette: () => {},
};

// ── Render ──

// Chat-list updates arrive often (statuses while chats stream) and mostly
// change nothing visible: keeping the DOM when the markup is the same
// keeps hover states and tooltips alive.
let lastSidebarHTML = '';

registerRenderer('sidebar', () => {
    const host = $('#sidebar');
    if (!host) return;
    const railMode = S.collapsed && innerWidth > NARROW_PX;
    host.classList.toggle('collapsed', railMode);
    const html = railMode ? railHTML() : sidebarHTML();
    if (html !== lastSidebarHTML || !host.firstElementChild) {
        const top = $('#sb-scroll')?.scrollTop ?? 0;
        host.innerHTML = html;
        lastSidebarHTML = html;
        const scroll = $('#sb-scroll');
        if (scroll) scroll.scrollTop = top;
    }
    document.getElementById('app')?.classList.toggle('sh-drawer-open', S.drawerOpen);
    document.getElementById('app')?.classList.toggle('sh-sidebar-collapsed', railMode);
});

onMenuForChange((key) => {
    S.menuFor = key;
    soon('sidebar');
});

export function orderedWorkspaces(): WorkspaceInfo[] {
    const cur = currentWs();
    const list = S.workspaces.filter((w) => !(S.prefs.hideSleepingWorkspaces && w.status === 'sleeping' && w !== cur));
    const sort = S.prefs.workspaceSort ?? 'manual';
    if (sort === 'name') return [...list].sort((a, b) => a.name.localeCompare(b.name));
    if (sort === 'recent') {
        const last = (w: WorkspaceInfo): number => Math.max(w.lastActive ?? 0, ...chatsOf(w.id).map((c) => c.updatedAt));
        return [...list].sort((a, b) => last(b) - last(a));
    }
    return list;
}

function sidebarHTML(): string {
    const ws = currentWs();
    return `
        <div class="sb-top">
            <div class="sb-brand">${logo()}<span class="wordmark">ECA</span></div>
            <button class="sh-icon-btn sm" data-act="toggleSidebar" data-tip="Collapse sidebar" data-kbd="Mod+B" aria-label="Collapse sidebar">${icon('panel')}</button>
        </div>
        <div class="sb-actions">
            <button class="sb-new" data-act="newChat" data-tip="${ws ? `New chat in ${esc(ws.name)}` : 'Open a folder first'}" data-kbd="Mod+N">
                ${icon('newChat')}
                <span class="label">New chat${ws ? `<span class="where">in ${esc(ws.name)}</span>` : ''}</span>
            </button>
            <button class="sb-search" data-act="openPalette">
                ${icon('search')}<span class="label">Search chats &amp; actions</span>${kbd('Mod+K')}
            </button>
        </div>
        <div class="sb-scroll" id="sb-scroll">
            ${attentionHTML()}
            ${pinnedHTML()}
            ${workspacesHTML()}
        </div>
        ${footerHTML()}`;
}

function waitingApproval(): Chat[] {
    return S.chats.filter((c) => c.status === 'approval' && c.id !== S.selectedChatId && !c.archived && wsById(c.wsId));
}

function attentionHTML(): string {
    const waiting = waitingApproval();
    if (!waiting.length) return '';
    const c = waiting[0];
    const w = wsById(c.wsId)!;
    const title = waiting.length === 1 ? '1 chat needs your approval' : `${waiting.length} chats need your approval`;
    return `<button class="attention" data-act="openAttention">
        ${icon('shieldAlert')}
        <span class="txt"><b>${title}</b><span>${esc(w.name)} › ${esc(c.title)}</span></span>
        ${icon('arrowRight', 'sm')}
    </button>`;
}

function pinnedHTML(): string {
    const pinned = S.chats
        .filter((c) => c.pinned && !c.archived && !c.draft && wsById(c.wsId))
        .sort((a, b) => b.updatedAt - a.updatedAt);
    if (!pinned.length) return '';
    return `<div class="sb-section">
        <div class="sb-section-head"><span>Pinned</span></div>
        ${pinned.map((c) => chatRowHTML(c, { pinned: true })).join('')}
    </div>`;
}

function workspacesHTML(): string {
    const list = orderedWorkspaces();
    const hidden = S.workspaces.length - list.length;
    return `<div class="sb-section">
        <div class="sb-section-head">
            <span>Workspaces</span><span class="sh-spacer"></span>
            <button class="sh-icon-btn xs hover-only" data-act="wsSectionMenu" data-tip="Sort &amp; view options" aria-label="Workspace options">${icon('more')}</button>
            <button class="sh-icon-btn xs" data-act="addWorkspace" data-tip="Add workspace (open folder)" data-kbd="Mod+O" aria-label="Add workspace">${icon('plus')}</button>
        </div>
        ${list.map(wsHTML).join('')}
        ${hidden > 0 ? `<button class="show-more ws-hidden" data-act="showSleeping">${icon('moon', 'xs')} ${hidden} sleeping workspace${hidden > 1 ? 's' : ''} hidden</button>` : ''}
        ${S.loaded.workspaces && S.workspaces.length === 0 ? '<div class="ws-empty ws-none">No workspaces yet.</div>' : ''}
        <button class="sb-add-ws" data-act="addWorkspace">${icon('folderPlus')}Add workspace…</button>
    </div>`;
}

function statusTip(ws: WorkspaceInfo): string {
    switch (ws.status) {
        case 'running': return `ECA server running${ws.serverVersion ? ` · v${ws.serverVersion}` : ''}`;
        case 'starting': return `Starting the ECA server…${ws.progress ? ` ${ws.progress.label}` : ''}`;
        case 'sleeping': return 'Sleeping — server stopped to save memory. Opening a chat wakes it.';
        case 'failed': return `Failed — ${ws.error ? ws.error.detail : 'see the logs'}`;
    }
}

export function wsDot(ws: WorkspaceInfo, extra = ''): string {
    switch (ws.status) {
        case 'running': return `<span class="sh-dot ok ${extra}"></span>`;
        case 'starting': return `<span class="sh-dot warn pulse ${extra}"></span>`;
        case 'sleeping': return `<span class="sh-dot hollow ${extra}"></span>`;
        case 'failed': return `<span class="sh-dot danger ${extra}"></span>`;
    }
}

function progressHTML(ws: WorkspaceInfo): string {
    const p = ws.progress ?? { label: 'Starting ECA server', n: 0, total: 0 };
    const dl = p.download && p.download.total > 0 ? p.download : null;
    const steps = dl ? ` ${Math.floor((dl.received / dl.total) * 100)}%` : p.total > 0 ? ` ${p.n}/${p.total}` : '';
    const pct = dl ? (dl.received / dl.total) * 100 : p.total > 0 ? (p.n / p.total) * 100 : -1;
    const bar = pct >= 0
        ? `<div class="sh-progress"><span style="width:${Math.min(100, Math.round(pct))}%"></span></div>`
        : '<div class="sh-progress indeterminate"><span></span></div>';
    return `<div class="ws-msg progress-msg"><span>${esc(p.label)}…${steps}</span>${bar}</div>`;
}

/**
 * Whether a chat is listed under its workspace: pinned chats live in the
 * Pinned section instead; archived ones (pinned or not) only show while
 * the workspace's "Show archived chats" is on.
 */
function listedUnderWorkspace(c: Chat): boolean {
    if (c.archived) return !!S.showArchived[c.wsId];
    return !c.pinned || c.draft;
}

function workspaceList(wsId: string): Chat[] {
    return chatsOf(wsId).filter(listedUnderWorkspace).sort(chatSort);
}

function wsHTML(ws: WorkspaceInfo): string {
    const cur = currentWs();
    const isCur = !!cur && cur.id === ws.id;
    const own = chatsOf(ws.id);
    const list = workspaceList(ws.id);
    const expanded = ws.expanded;

    let badges = '';
    if (!expanded) {
        const appr = own.filter((c) => c.status === 'approval').length;
        const run = own.filter((c) => c.status === 'running').length;
        const unread = own.filter((c) => c.unread).length;
        if (appr) badges += `<span class="sh-badge approval" data-tip="${appr} waiting for approval">${icon('shieldAlert', 'xs')}${appr}</span>`;
        if (run) badges += `<span class="sh-badge running" data-tip="${run} running"><span class="sh-spinner tiny"></span>${run}</span>`;
        if (unread) badges += `<span class="sh-dot accent" data-tip="${unread} finished while you were away"></span>`;
    }

    const stateLabel = ({ sleeping: 'sleeping', starting: 'starting…', failed: 'failed' } as Record<string, string>)[ws.status] ?? '';

    let body = '';
    if (expanded) {
        if (ws.status === 'failed') {
            body += `<div class="ws-msg error">${icon('alertCircle', 'sm')}<div>
                <div class="ws-err-title">${esc(ws.error?.title ?? 'ECA server failed to start')}</div>
                <div class="ws-err-detail">${esc(ws.error?.detail ?? 'See the logs for details.')}</div>
                <div class="actions"><button type="button" class="sh-link" data-act="wsRetry" data-id="${esc(ws.id)}">Retry</button><button type="button" class="sh-link" data-act="wsOpenConfig" data-id="${esc(ws.id)}">Open config</button><button type="button" class="sh-link" data-act="wsLogs" data-id="${esc(ws.id)}">Logs</button></div>
            </div></div>`;
        } else if (ws.status === 'starting') {
            body += progressHTML(ws);
        } else if (ws.status === 'sleeping') {
            body += `<div class="ws-msg sleep">${icon('moon', 'xs')}<span>Server sleeping</span><button type="button" class="sh-link" data-act="wsWake" data-id="${esc(ws.id)}">Wake</button></div>`;
        }
        const limit = S.showAll[ws.id] ? Infinity : MAX_VISIBLE_CHATS;
        const visible = list.filter((c, i) => i < limit || c.id === S.selectedChatId);
        body += visible.map((c) => chatRowHTML(c)).join('');
        const pinnedHere = own.some((c) => c.pinned && !c.archived && !c.draft);
        if (list.length === 0 && !pinnedHere) {
            body += `<div class="ws-empty">No chats yet · <button type="button" class="sh-link" data-act="newChatIn" data-id="${esc(ws.id)}">start one</button></div>`;
        }
        if (list.length > MAX_VISIBLE_CHATS) {
            body += `<button class="show-more" data-act="toggleShowAll" data-id="${esc(ws.id)}">${S.showAll[ws.id] ? 'Show less' : `Show ${list.length - visible.length} more`}</button>`;
        }
    }

    return `<div class="ws ${ws.status} ${expanded ? 'expanded' : ''} ${isCur ? 'current' : ''}" data-ws="${esc(ws.id)}">
        <div class="ws-row ${S.menuFor === `ws:${ws.id}` ? 'menu-open' : ''}" id="sb-ws-${esc(ws.id)}" role="button" tabindex="0" aria-expanded="${expanded}" data-keys="sbRow" data-act="toggleWs" data-id="${esc(ws.id)}" data-ctx="wsMenu">
            <span class="chev">${icon('chevRight', 'xs')}</span>
            <span class="ws-status" data-tip="${esc(statusTip(ws))}">${ws.status === 'starting' ? '<span class="sh-spinner small"></span>' : wsDot(ws)}</span>
            <span class="ws-name" data-tip="${esc(ws.path)}">${esc(ws.name)}</span>
            ${stateLabel ? `<span class="ws-state">${stateLabel}</span>` : ''}
            ${badges ? `<span class="ws-badges">${badges}</span>` : ''}
            <span class="ws-actions">
                <button class="sh-icon-btn xs" data-act="newChatIn" data-id="${esc(ws.id)}" data-tip="New chat in ${esc(ws.name)}" aria-label="New chat in ${esc(ws.name)}">${icon('plus')}</button>
                <button class="sh-icon-btn xs" data-act="wsMenu" data-id="${esc(ws.id)}" data-tip="Workspace actions" aria-label="Workspace actions">${icon('more')}</button>
            </span>
        </div>
        ${body}
    </div>`;
}

export function chatStatusIcon(c: Chat, pinned = false): string {
    if (c.status === 'running') return '<span class="sh-spinner"></span>';
    if (c.status === 'approval') return `<span class="cr-ic approval">${icon('shieldAlert', 'xs')}</span>`;
    if (c.unread) return '<span class="sh-dot accent"></span>';
    if (c.draft) return icon('pencil', 'xs');
    if (pinned) return icon('pin', 'xs');
    return '';
}

function chatRowHTML(c: Chat, opts: { pinned?: boolean } = {}): string {
    const ws = wsById(c.wsId);
    const active = c.id === S.selectedChatId;
    const dim = !!ws && (ws.status === 'sleeping' || ws.status === 'failed');
    const cls = [
        'chat-row', active && 'active', c.status !== 'idle' && `st-${c.status}`, c.unread && 'unread', c.draft && 'draft',
        c.archived && 'archived', opts.pinned && 'pinned-row', dim && !active && 'dim', S.menuFor === `chat:${c.id}` && 'menu-open',
    ].filter(Boolean).join(' ');

    let meta: string;
    if (c.status === 'approval') meta = '<span class="cr-meta hide-on-hover"><span class="sh-badge approval">Approve</span></span>';
    else if (c.draft) meta = '<span class="cr-meta hide-on-hover">draft</span>';
    else if (c.archived) meta = '<span class="cr-meta hide-on-hover">archived</span>';
    else if (opts.pinned) meta = `<span class="cr-ws cr-meta hide-on-hover">${esc(ws?.name ?? '')}</span>`;
    else if (c.updatedAt > 0) meta = `<span class="cr-meta hide-on-hover" title="${esc(new Date(c.updatedAt).toLocaleString())}">${relTime(c.updatedAt)}</span>`;
    else meta = '';

    const renaming = S.renaming?.chatId === c.id;
    const title = renaming
        ? `<input id="sb-rename-input" class="cr-rename" value="${esc(S.renaming!.value)}" data-keys="rename" data-input="renameInput" spellcheck="false" autocomplete="off" data-select-all aria-label="Chat title">`
        : `<span class="cr-title">${esc(c.title)}</span>`;

    // Keyboard: the open chat is a Tab stop, the arrows walk the rows (an id
    // keeps the focus across re-renders, see preserveFocus).
    return `<div class="${cls}" id="sb-${opts.pinned ? 'pin' : 'chat'}-${esc(c.id)}" role="button" tabindex="${active ? 0 : -1}"${active ? ' aria-current="true"' : ''} data-keys="sbRow" data-act="openChat" data-id="${esc(c.id)}" data-ctx="chatMenu" title="${esc(c.title)}">
        <span class="cr-status">${chatStatusIcon(c, opts.pinned)}</span>
        ${title}
        ${renaming ? '' : meta}
        ${renaming ? '' : `<button class="sh-icon-btn xs cr-more" data-act="chatMenu" data-id="${esc(c.id)}" data-tip="Chat actions" aria-label="Chat actions">${icon('more')}</button>`}
    </div>`;
}

function footerHTML(): string {
    const icons = `
        <button class="sh-icon-btn" data-act="openSettings" data-tip="Settings" data-kbd="Mod+," aria-label="Settings">${icon('settings')}</button>
        <button class="sh-icon-btn" data-act="helpMenu" data-tip="Help &amp; shortcuts" aria-label="Help">${icon('help')}</button>`;
    const summary = S.providers;
    if (!summary) {
        return `<div class="sb-footer">
            <button class="sb-account" data-act="openProviders" data-tip="Models &amp; providers">
                <span class="prov-ico">${icon('cpu', 'sm')}</span>
                <span class="txt"><span class="t">Models &amp; providers</span><span class="s">${S.workspaces.length ? 'Loading…' : 'Open a workspace to load'}</span></span>
            </button>${icons}</div>`;
    }
    const connected = summary.providers.filter((p) => isConnectedStatus(p.status));
    const [defProvider, ...rest] = (summary.defaultModel ?? '').split('/');
    const defModel = rest.join('/');
    // An expired login only deserves the footer when it's the one in use
    // (the default model's provider) or nothing else is connected.
    const expired = summary.providers.find((p) => p.status === 'expired'
        && (p.id === defProvider || connected.length === 0));
    if (expired) {
        return `<div class="sb-footer">
            <button class="sb-account warn" data-act="openProviders">
                <span class="prov-ico">${icon('key', 'sm')}<span class="sh-dot approval"></span></span>
                <span class="txt"><span class="t">${esc(expired.label)} login expired</span><span class="s">Click to reconnect</span></span>
            </button>${icons}</div>`;
    }
    if (!connected.length) {
        return `<div class="sb-footer">
            <button class="sb-account warn" data-act="openProviders">
                <span class="prov-ico">${icon('key', 'sm')}<span class="sh-dot approval"></span></span>
                <span class="txt"><span class="t">Connect a model</span><span class="s">No provider connected yet</span></span>
            </button>${icons}</div>`;
    }
    const primary = connected.find((p) => p.id === defProvider) ?? connected[0];
    return `<div class="sb-footer">
        <button class="sb-account" data-act="openProviders" data-tip="Models &amp; providers">
            <span class="prov-ico">${icon('cpu', 'sm')}<span class="sh-dot ok"></span></span>
            <span class="txt"><span class="t">${esc(primary.label)}${connected.length > 1 ? ` <span class="sh-subtle">+${connected.length - 1} more</span>` : ''}</span>
            <span class="s">Default model · ${esc(defModel || summary.defaultModel || '—')}</span></span>
        </button>${icons}</div>`;
}

// ── Collapsed rail ──

function railHTML(): string {
    return `<div class="rail">
        <button class="sh-icon-btn" data-act="toggleSidebar" data-tip="Expand sidebar" data-kbd="Mod+B" data-tip-side="right" aria-label="Expand sidebar">${icon('panel')}</button>
        <button class="sh-icon-btn" data-act="newChat" data-tip="New chat" data-kbd="Mod+N" data-tip-side="right" aria-label="New chat">${icon('newChat')}</button>
        <button class="sh-icon-btn" data-act="openPalette" data-tip="Search" data-kbd="Mod+K" data-tip-side="right" aria-label="Search">${icon('search')}</button>
        <div class="rail-sep"></div>
        <div class="rail-list">
            ${orderedWorkspaces().map(railWsHTML).join('')}
            <button class="sh-icon-btn" data-act="addWorkspace" data-tip="Add workspace" data-tip-side="right" aria-label="Add workspace">${icon('plus')}</button>
        </div>
        <div class="sh-spacer"></div>
        <button class="sh-icon-btn" data-act="openSettings" data-tip="Settings" data-kbd="Mod+," data-tip-side="right" aria-label="Settings">${icon('settings')}</button>
    </div>`;
}

function railWsHTML(ws: WorkspaceInfo): string {
    const own = chatsOf(ws.id);
    const appr = own.filter((c) => c.status === 'approval').length;
    const run = own.filter((c) => c.status === 'running').length;
    const unread = own.filter((c) => c.unread).length;
    const badge = appr ? `<span class="rail-badge">${appr}</span>`
        : run ? `<span class="rail-badge running">${run}</span>`
            : unread ? `<span class="rail-badge unread">${unread}</span>` : '';
    const cur = currentWs();
    const label = ({ running: 'Running', starting: 'Starting…', sleeping: 'Sleeping', failed: 'Failed' } as Record<string, string>)[ws.status];
    return `<button class="rail-ws ${ws.status} ${cur?.id === ws.id ? 'current' : ''}" data-act="railWs" data-id="${esc(ws.id)}" data-tip="${esc(ws.name)} · ${label}" data-tip-side="right">
        ${esc(initials(ws.name))}${ws.status !== 'sleeping' ? wsDot(ws, 'rail-dot') : ''}${badge}
    </button>`;
}

ACT.railWs = (el) => {
    const ws = wsById(el.dataset.id);
    if (!ws) return;
    const chats = chatsOf(ws.id).filter((c) => !c.archived && !c.draft).sort(chatSort);
    const items: MenuItem[] = [
        { header: ws.name },
        { label: 'New chat', icon: 'newChat', act: () => newChatIn(ws.id) },
        { sep: true },
        ...chats.slice(0, 8).map((c): MenuItem => ({
            label: c.title,
            iconHtml: `<span class="rail-menu-ic">${chatStatusIcon(c) || icon('message', 'sm')}</span>`,
            right: relTime(c.updatedAt),
            act: () => openChat(c.id),
        })),
        ...(chats.length > 8 ? [{ label: `All ${chats.length} chats…`, icon: 'search' as const, act: () => sidebarHooks.openPalette(`${ws.name} `) }] : []),
        ...(chats.length === 0 ? [{ label: 'No chats yet', disabled: true }] : []),
    ];
    openMenu(el, items, { side: 'right', width: 300 });
};

// ── Chat operations ──

export function openChat(id: string): void {
    const c = chatById(id);
    if (!c) return;
    S.drawerOpen = false;
    S.renaming = null;
    if (c.unread) c.unread = false;
    api?.selectChat(id);
    soon('sidebar');
    revealInSidebar(id);
}

export function newChatIn(wsId: string): void {
    const ws = wsById(wsId);
    if (!ws) {
        addWorkspace();
        return;
    }
    S.drawerOpen = false;
    api?.newChat(wsId);
}

export function newChatInCurrent(): void {
    const ws = currentWs();
    if (ws) newChatIn(ws.id);
    else addWorkspace();
}

export function addWorkspace(): void {
    api?.addWorkspace();
}

function revealInSidebar(id: string): void {
    requestAnimationFrame(() => {
        document.querySelector(`#sidebar .chat-row[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
    });
}

/** Rename in place (sidebar row), or in the top bar when the row isn't visible. */
export function startRename(chatId: string): void {
    const c = chatById(chatId);
    if (!c || c.draft) return;
    if (innerWidth <= NARROW_PX && !S.drawerOpen) {
        // The sidebar is a closed drawer: the open chat renames in its top
        // bar; another one opens the drawer on its row.
        if (chatId === S.selectedChatId) {
            window.dispatchEvent(new CustomEvent('eca-desktop:rename-top', { detail: { chatId } }));
            return;
        }
        S.drawerOpen = true;
    } else if (S.collapsed && innerWidth > NARROW_PX) {
        // Rail mode has no rows: expand (drawn now — main confirms with
        // `sidebar-collapse-changed`, which keeps it expanded).
        S.collapsed = false;
        api?.toggleSidebar();
    }
    S.renaming = { chatId, value: c.title };
    const ws = wsById(c.wsId);
    if (ws && (!c.pinned || c.archived)) {
        if (!ws.expanded) {
            ws.expanded = true;
            api?.setWorkspaceExpanded(ws.id, true);
        }
        // Make sure the row is rendered (it may sit past "Show N more").
        if (c.archived) S.showArchived[ws.id] = true;
        const idx = workspaceList(ws.id).findIndex((x) => x.id === chatId);
        if (idx >= MAX_VISIBLE_CHATS && chatId !== S.selectedChatId) S.showAll[ws.id] = true;
    }
    focusAfterRender('sb-rename-input');
    soon('sidebar');
}

function commitRename(value: string): void {
    if (!S.renaming) return;
    const c = chatById(S.renaming.chatId);
    const title = value.replace(/\s+/g, ' ').trim();
    S.renaming = null;
    if (c && title && title !== c.title) {
        c.title = title;
        S.titleOverrides[c.id] = title;
        api?.renameChat(c.id, title);
    }
    soon('sidebar');
}

function cancelRename(): void {
    S.renaming = null;
    soon('sidebar');
}

INPUT.renameInput = (el) => {
    if (S.renaming) S.renaming.value = (el as HTMLInputElement).value;
};

/** Back to the chat's prompt (after a keyboard-driven edit in the sidebar, a closed dialog…). */
export function focusComposer(): void {
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('#root .prompt-area .field')?.focus());
}

KEYS.rename = (el, ev) => {
    if (ev.key === 'Enter') {
        ev.preventDefault();
        commitRename((el as HTMLInputElement).value);
        focusComposer();
        return true;
    }
    if (ev.key === 'Escape') {
        ev.preventDefault();
        cancelRename();
        focusComposer();
        return true;
    }
    return false;
};

document.addEventListener('focusout', (ev) => {
    const target = ev.target as HTMLInputElement;
    if (target.id !== 'sb-rename-input') return;
    const value = target.value;
    setTimeout(() => {
        if (!S.renaming) return;
        if (document.activeElement?.id === 'sb-rename-input') return; // re-rendered, still editing
        commitRename(value);
    }, 0);
});

export function togglePin(chat: Chat): void {
    // Menus and the palette hold the Chat of when they opened: act on
    // the current one (it may have been pinned / unpinned meanwhile).
    const c = chatById(chat.id) ?? chat;
    const pinned = !c.pinned;
    c.pinned = pinned;
    api?.setChatPinned(c.id, pinned);
    soon('sidebar');
    toast({ icon: 'pin', title: pinned ? 'Pinned to the top of the sidebar' : 'Unpinned', text: c.title, timeout: 2500 });
}

/** Another chat to show when `removed` goes away: a sibling, else a new chat. */
function selectFallback(removed: Chat): void {
    const sibling = S.chats
        .filter((c) => c.id !== removed.id && c.wsId === removed.wsId && !c.archived && !c.draft)
        .sort(chatSort)[0];
    if (sibling) api?.selectChat(sibling.id);
    else api?.newChat(removed.wsId);
}

function toggleArchive(chat: Chat): void {
    const c = chatById(chat.id) ?? chat;
    const archived = !c.archived;
    c.archived = archived;
    api?.setChatArchived(c.id, archived);
    if (archived && S.selectedChatId === c.id) selectFallback(c);
    soon('sidebar');
    if (archived) {
        toast({
            icon: 'archive',
            title: 'Chat archived',
            text: `“${c.title}” is hidden from the sidebar. Find it with search or “Show archived chats”.`,
            actions: [{ label: 'Undo', act: () => api?.setChatArchived(c.id, false) }],
            timeout: 6000,
            timer: true,
        });
    }
}

export function deleteChat(c: Chat): void {
    if (c.draft) {
        selectFallback(c);
        return;
    }
    const wasSelected = S.selectedChatId === c.id;
    const doDelete = (): void => {
        if ((S.prefs.deleteMode ?? 'undo') === 'undo') {
            api?.deleteChat(c.id, UNDO_WINDOW_MS);
            S.chats = S.chats.filter((x) => x.id !== c.id);
            soon('sidebar');
            toast({
                icon: 'trash',
                title: 'Chat deleted',
                text: `“${c.title}”`,
                actions: [{
                    label: 'Undo',
                    act: () => {
                        api?.cancelDeleteChat(c.id);
                        if (wasSelected) api?.selectChat(c.id);
                    },
                }],
                timeout: UNDO_WINDOW_MS,
                timer: true,
            });
        } else {
            api?.deleteChat(c.id);
            toast({ icon: 'trash', title: 'Chat deleted', text: `“${c.title}”`, timeout: 3000 });
        }
    };
    if ((S.prefs.deleteMode ?? 'undo') === 'confirm') {
        const count = c.messageCount ? `its ${c.messageCount} messages` : 'all its messages';
        confirmDialog({
            title: 'Delete chat?',
            body: `“<b class="sh-strong">${esc(c.title)}</b>” and ${count} will be permanently deleted from this workspace.`,
            confirmLabel: 'Delete',
            danger: true,
            onConfirm: doDelete,
        });
    } else {
        doDelete();
    }
}

/**
 * Export a chat as Markdown. The webview owns the export (of the chat it
 * shows); `chatId` makes it refuse if that isn't this chat. Opens the
 * chat first if needed.
 */
export function exportChat(c: Chat): void {
    if (S.selectedChatId === c.id) {
        postToWebview('chat/exportCurrent', { chatId: c.id });
        return;
    }
    openChat(c.id);
    // Wait until the webview shows the chat's messages, then export.
    const started = Date.now();
    const timer = setInterval(() => {
        const onIt = S.selectedChatId === c.id;
        const loaded = onIt && (document.querySelector('#root .messages-container')?.childElementCount ?? 0) > 0;
        if (loaded) {
            clearInterval(timer);
            postToWebview('chat/exportCurrent', { chatId: c.id });
        } else if (!onIt || Date.now() - started > 8000) {
            // The user moved on, or it never loaded: export nothing rather
            // than whatever is on screen.
            clearInterval(timer);
            if (onIt) toast({ kind: 'danger', icon: 'alertCircle', title: 'Chat not exported', text: `“${c.title}” didn’t open in time — try again once it shows.`, timeout: 6000 });
        }
    }, 200);
}

export function chatMenuItems(c: Chat): MenuItem[] {
    // Actions look the chat up again when run: it may have changed while
    // the menu was open (a chat-list update replaces the Chat objects).
    const now = (): Chat => chatById(c.id) ?? c;
    return [
        { id: 'rename', label: 'Rename', icon: 'pencil', kbd: 'F2', disabled: c.draft, act: () => startRename(c.id) },
        { id: 'pin', label: c.pinned ? 'Unpin' : 'Pin to top', icon: 'pin', disabled: c.draft, act: () => togglePin(now()) },
        { id: 'export', label: 'Export as Markdown…', icon: 'download', kbd: 'Mod+Shift+E', disabled: c.draft, act: () => exportChat(now()) },
        { sep: true },
        { id: 'archive', label: c.archived ? 'Unarchive' : 'Archive', icon: 'archive', disabled: c.draft, act: () => toggleArchive(now()) },
        { id: 'delete', label: c.draft ? 'Discard draft' : 'Delete…', icon: 'trash', danger: true, act: () => deleteChat(now()) },
    ];
}

// Double-click to rename is detected via `click.detail`: the first click
// re-renders the row, so a native `dblclick` would target a detached node.
// The first click can also shift the list (selecting a chat drops the
// "New chat" draft row), so the rename targets the chat that received
// the first click, not whatever row is under the second one.
let lastRowClick: { id: string; at: number } | null = null;

ACT.openChat = (el, ev) => {
    if ((ev.target as Element).closest('input')) return;
    const id = el.dataset.id!;
    if (ev.detail >= 2) {
        const first = lastRowClick && Date.now() - lastRowClick.at < 800 ? lastRowClick.id : id;
        lastRowClick = null;
        startRename(first);
        return;
    }
    lastRowClick = { id, at: Date.now() };
    if (S.selectedChatId === id && !S.drawerOpen) return;
    openChat(id);
};

ACT.chatMenu = (el) => {
    const c = chatById(el.dataset.id);
    if (c) openMenu(el, chatMenuItems(c), { menuFor: `chat:${c.id}` });
};

CTX.chatMenu = (el, ev) => {
    const c = chatById(el.dataset.id);
    if (c) openMenu({ x: ev.clientX, y: ev.clientY }, chatMenuItems(c), { menuFor: `chat:${c.id}` });
};

/**
 * The sidebar's rows from the keyboard: ↑/↓ (Home/End) walk the
 * workspaces and chats, Enter or Space opens a chat / folds a workspace,
 * →/← unfold / fold it, Shift+F10 or the Menu key opens the row's menu.
 * Keys on the buttons inside a row are theirs.
 */
KEYS.sbRow = (el, ev) => {
    if (ev.target !== el) return false;
    const rows = $$<HTMLElement>('#sidebar .chat-row, #sidebar .ws-row').filter((r) => r.offsetParent !== null);
    const at = rows.indexOf(el);
    const go = (i: number): boolean => {
        ev.preventDefault();
        rows[Math.max(0, Math.min(rows.length - 1, i))]?.focus();
        return true;
    };
    // The row's click and context-menu handlers, as if clicked once.
    const asClick = { target: el, detail: 1 } as unknown as MouseEvent;
    switch (ev.key) {
        case 'ArrowDown': return go(at + 1);
        case 'ArrowUp': return go(at - 1);
        case 'Home': return go(0);
        case 'End': return go(rows.length - 1);
        case 'Enter':
        case ' ':
            ev.preventDefault();
            ACT[el.dataset.act!]?.(el, asClick);
            return true;
        case 'ArrowRight':
        case 'ArrowLeft': {
            if (!el.classList.contains('ws-row')) return false;
            ev.preventDefault();
            const open = el.getAttribute('aria-expanded') === 'true';
            if ((ev.key === 'ArrowRight') !== open) ACT.toggleWs?.(el, asClick);
            return true;
        }
        case 'ContextMenu':
        case 'F10': {
            if (ev.key === 'F10' && !ev.shiftKey) return false;
            ev.preventDefault();
            const r = el.getBoundingClientRect();
            CTX[el.dataset.ctx!]?.(el, { target: el, clientX: r.left + 24, clientY: r.bottom } as unknown as MouseEvent);
            return true;
        }
    }
    return false;
};

ACT.openAttention = (el) => {
    const waiting = waitingApproval();
    if (waiting.length === 1) {
        openChat(waiting[0].id);
        return;
    }
    openMenu(el, waiting.map((c): MenuItem => ({
        label: c.title, desc: wsById(c.wsId)?.name, icon: 'shieldAlert', right: relTime(c.updatedAt), act: () => openChat(c.id),
    })), { width: 300 });
};

// ── Workspace operations ──

export function sleepWorkspace(ws: WorkspaceInfo): void {
    const busy = chatsOf(ws.id).filter((c) => c.status === 'running' || c.status === 'approval');
    const go = (): void => api?.sleepWorkspace(ws.id);
    if (busy.length) {
        confirmDialog({
            title: `Stop ${ws.name}?`,
            body: `${busy.length} chat${busy.length > 1 ? 's are' : ' is'} still working in this workspace. Stopping the server will interrupt ${busy.length > 1 ? 'them' : 'it'}.`,
            confirmLabel: 'Stop and sleep',
            danger: true,
            onConfirm: go,
        });
    } else {
        go();
    }
}

export function removeWorkspace(ws: WorkspaceInfo): void {
    const go = (): void => {
        api?.removeWorkspace(ws.id);
        toast({
            icon: 'folder',
            title: `Removed ${ws.name} from the sidebar`,
            text: 'Server stopped. Its chats are kept on disk — add the folder again to get them back.',
            actions: [{ label: 'Undo', act: () => api?.addWorkspace(ws.uri) }],
            timeout: 7000,
            timer: true,
        });
    };
    const busy = chatsOf(ws.id).filter((c) => c.status === 'running' || c.status === 'approval').length;
    if (busy) {
        confirmDialog({
            title: `Remove ${ws.name}?`,
            body: `${busy} chat${busy > 1 ? 's are' : ' is'} still working in this workspace and will be interrupted. Its chats stay on disk.`,
            confirmLabel: 'Remove',
            danger: true,
            onConfirm: go,
        });
    } else {
        go();
    }
}

export function openLogs(): void {
    openWebviewRoute('/settings', { tab: 'logs' });
}

function wsMenuItems(ws: WorkspaceInfo): MenuItem[] {
    const archived = chatsOf(ws.id).filter((c) => c.archived).length;
    const items: MenuItem[] = [{ label: 'New chat', icon: 'newChat', act: () => newChatIn(ws.id) }, { sep: true }];
    if (ws.status === 'running') {
        items.push(
            { label: 'Restart server', icon: 'refresh', act: () => api?.restartWorkspace(ws.id) },
            { label: 'Stop server (sleep)', icon: 'moon', desc: 'Frees memory. Chats stay listed; opening one wakes it.', act: () => sleepWorkspace(ws) },
        );
    } else if (ws.status === 'sleeping') {
        items.push({ label: 'Wake (start server)', icon: 'power', act: () => api?.wakeWorkspace(ws.id) });
    } else if (ws.status === 'failed') {
        items.push(
            { label: 'Retry', icon: 'refresh', act: () => api?.restartWorkspace(ws.id) },
            { label: 'View logs', icon: 'scroll', act: openLogs },
        );
    } else if (ws.status === 'starting') {
        items.push({ label: 'Cancel start', icon: 'x', act: () => api?.sleepWorkspace(ws.id) });
    }
    items.push(
        { sep: true },
        { label: `Reveal in ${fileManagerName()}`, icon: 'folderOpen', act: () => api?.revealWorkspace(ws.id) },
        {
            label: 'Copy path', icon: 'copy',
            act: () => {
                api?.copyWorkspacePath(ws.id);
                toast({ icon: 'copy', title: 'Path copied', text: ws.path, timeout: 2000 });
            },
        },
        { label: 'Workspace config', icon: 'code', right: '.eca/config.json', act: () => api?.openWorkspaceConfig(ws.id) },
        {
            label: S.showArchived[ws.id] ? 'Hide archived chats' : `Show archived chats (${archived})`,
            icon: 'archive',
            disabled: !archived && !S.showArchived[ws.id],
            act: () => {
                S.showArchived[ws.id] = !S.showArchived[ws.id];
                if (!ws.expanded) {
                    ws.expanded = true;
                    api?.setWorkspaceExpanded(ws.id, true);
                }
                soon('sidebar');
            },
        },
    );
    // "Manual order" (the sidebar's default sort) is the order set here.
    const order = orderedWorkspaces();
    const at = order.findIndex((w) => w.id === ws.id);
    if ((S.prefs.workspaceSort ?? 'manual') === 'manual' && order.length > 1 && at >= 0) {
        // Indexes in the full list (sleeping workspaces may be hidden).
        const indexOf = (id: string): number => S.workspaces.findIndex((w) => w.id === id);
        items.push(
            { sep: true },
            { label: 'Move up', icon: 'chevUp', disabled: at === 0, act: () => api?.moveWorkspace(ws.id, indexOf(order[at - 1].id)) },
            { label: 'Move down', icon: 'chevDown', disabled: at === order.length - 1, act: () => api?.moveWorkspace(ws.id, indexOf(order[at + 1].id)) },
        );
    }
    items.push(
        { sep: true },
        { label: 'Remove from sidebar', icon: 'x', danger: true, desc: 'Stops its server. Chats are kept — re-add the folder anytime.', act: () => removeWorkspace(ws) },
    );
    return items;
}

ACT.toggleWs = (el, ev) => {
    if ((ev.target as Element).closest('.ws-actions')) return;
    const ws = wsById(el.dataset.id);
    if (!ws) return;
    ws.expanded = !ws.expanded;
    api?.setWorkspaceExpanded(ws.id, ws.expanded);
    soon('sidebar');
};

ACT.wsMenu = (el) => {
    const ws = wsById(el.dataset.id);
    if (ws) openMenu(el, wsMenuItems(ws), { menuFor: `ws:${ws.id}`, width: 270 });
};

CTX.wsMenu = (el, ev) => {
    const ws = wsById(el.dataset.id);
    if (ws) openMenu({ x: ev.clientX, y: ev.clientY }, wsMenuItems(ws), { menuFor: `ws:${ws.id}`, width: 270 });
};

ACT.newChatIn = (el) => newChatIn(el.dataset.id!);
ACT.newChat = () => newChatInCurrent();
ACT.toggleShowAll = (el) => {
    const id = el.dataset.id!;
    S.showAll[id] = !S.showAll[id];
    soon('sidebar');
};
ACT.wsWake = (el) => api?.wakeWorkspace(el.dataset.id!);
ACT.wsRetry = (el) => api?.restartWorkspace(el.dataset.id!);
ACT.wsLogs = () => openLogs();
ACT.wsOpenConfig = (el) => api?.openWorkspaceConfig(el.dataset.id!);
ACT.addWorkspace = () => addWorkspace();
ACT.showSleeping = () => {
    void api?.setPreferences({ hideSleepingWorkspaces: false });
};
ACT.toggleSidebar = () => toggleSidebar();
ACT.openPalette = () => sidebarHooks.openPalette();
ACT.openSettings = () => openWebviewRoute('/settings');
ACT.openProviders = () => openWebviewRoute('/settings', { tab: 'providers' });

export function toggleSidebar(): void {
    if (innerWidth <= NARROW_PX) {
        S.drawerOpen = !S.drawerOpen;
        soon('sidebar');
    } else {
        api?.toggleSidebar();
    }
    closeMenu();
}

// Narrow windows: the sidebar is a drawer; clicking outside closes it.
document.addEventListener('mousedown', (ev) => {
    const t = ev.target as Element;
    if (S.drawerOpen && !t.closest('#sidebar') && !t.closest('#sh-menus') && !t.closest('[data-act="toggleSidebar"]')) {
        S.drawerOpen = false;
        soon('sidebar');
    }
});

ACT.wsSectionMenu = (el) => {
    const sort = S.prefs.workspaceSort ?? 'manual';
    const setSort = (v: 'manual' | 'recent' | 'name') => (): void => { void api?.setPreferences({ workspaceSort: v }); };
    openMenu(el, [
        { header: 'Sort workspaces' },
        { label: 'Manual order', checked: sort === 'manual', act: setSort('manual') },
        { label: 'Recent activity', checked: sort === 'recent', act: setSort('recent') },
        { label: 'Name', checked: sort === 'name', act: setSort('name') },
        { sep: true },
        {
            label: 'Hide sleeping workspaces', checked: !!S.prefs.hideSleepingWorkspaces,
            act: () => { void api?.setPreferences({ hideSleepingWorkspaces: !S.prefs.hideSleepingWorkspaces }); },
        },
        { label: 'Collapse all', act: () => setAllExpanded(false) },
        { label: 'Expand all', act: () => setAllExpanded(true) },
        { sep: true },
        { label: 'Put idle workspaces to sleep', act: sleepIdle },
    ], { checks: true, width: 250 });
};

function setAllExpanded(expanded: boolean): void {
    for (const w of S.workspaces) {
        if (w.expanded !== expanded) {
            w.expanded = expanded;
            api?.setWorkspaceExpanded(w.id, expanded);
        }
    }
    soon('sidebar');
}

export function sleepIdle(): void {
    const cur = currentWs();
    const idle = S.workspaces.filter((w) => w.status === 'running' && w !== cur
        && !chatsOf(w.id).some((c) => c.status === 'running' || c.status === 'approval'));
    idle.forEach((w) => api?.sleepWorkspace(w.id));
    toast({
        icon: 'moon',
        title: idle.length ? `${idle.length} workspace${idle.length > 1 ? 's' : ''} put to sleep` : 'No idle workspaces to put to sleep',
        timeout: 2500,
    });
}

/** Help menu items; hooks installed by palette.ts (shortcut sheet) and shell.ts (onboarding). */
export const helpHooks: { openShortcuts: () => void; replayOnboarding: () => void } = {
    openShortcuts: () => {},
    replayOnboarding: () => {},
};

ACT.helpMenu = (el) => openMenu(el, [
    { label: 'Keyboard shortcuts', icon: 'keyboard', kbd: 'Mod+/', act: () => helpHooks.openShortcuts() },
    { label: 'Documentation', icon: 'book', right: 'eca.dev', act: () => window.open('https://eca.dev', '_blank') },
    { label: 'Report an issue', icon: 'external', act: () => window.open('https://github.com/editor-code-assistant/eca-desktop/issues', '_blank') },
    { label: 'View logs', icon: 'scroll', act: openLogs },
    { sep: true },
    { label: 'Replay onboarding', icon: 'rocket', act: () => helpHooks.replayOnboarding() },
], { side: 'top', width: 250 });

// ── Keyboard navigation (Ctrl+Tab, Mod+1…9) follows the sidebar's visual order ──

/** Chats in the order the sidebar shows them (pinned, then each expanded workspace). */
export function visualChatOrder(): Chat[] {
    const out: Chat[] = [];
    const seen = new Set<string>();
    const push = (c: Chat): void => {
        if (!seen.has(c.id)) {
            seen.add(c.id);
            out.push(c);
        }
    };
    S.chats.filter((c) => c.pinned && !c.archived && !c.draft && wsById(c.wsId))
        .sort((a, b) => b.updatedAt - a.updatedAt).forEach(push);
    for (const ws of orderedWorkspaces()) {
        if (!ws.expanded) continue;
        const list = workspaceList(ws.id);
        const limit = S.showAll[ws.id] ? Infinity : MAX_VISIBLE_CHATS;
        list.filter((c, i) => i < limit || c.id === S.selectedChatId).forEach(push);
    }
    return out;
}

export function navigateChats(direction: 'next' | 'prev' | 'index', index?: number): void {
    const order = visualChatOrder();
    if (!order.length) return;
    const cur = order.findIndex((c) => c.id === S.selectedChatId);
    let target: number;
    if (direction === 'next') target = cur === -1 ? 0 : (cur + 1) % order.length;
    else if (direction === 'prev') target = cur === -1 ? order.length - 1 : (cur - 1 + order.length) % order.length;
    else if (typeof index === 'number' && index >= 0 && index < order.length) target = index;
    else return;
    const chat = order[target];
    if (chat && chat.id !== S.selectedChatId) openChat(chat.id);
}

/** Rename the selected chat (F2). */
export function renameCurrentChat(): void {
    const c = currentChat();
    if (c && c.id !== PENDING_CHAT_ID) startRename(c.id);
}

/**
 * Clear the selected chat's messages (Mod+Shift+K, palette, top-bar menu),
 * after asking: the server forgets the conversation for good, approvals the
 * user chose to remember included. The webview does the clearing.
 */
export function clearCurrentChat(): void {
    const c = currentChat();
    if (!c || c.id === PENDING_CHAT_ID || c.draft) return;
    confirmDialog({
        title: 'Clear messages?',
        body: `“<b class="sh-strong">${esc(c.title)}</b>” stays in the sidebar, but its messages are deleted and the agent `
            + 'forgets the conversation, including the tool calls you approved with “remember”. This can’t be undone.',
        confirmLabel: 'Clear messages',
        danger: true,
        onConfirm: () => postToWebview('chat/clearCurrent'),
    });
}
