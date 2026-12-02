// ============================================================
// Shell — command palette (Mod+K) and keyboard shortcut sheet (Mod+/)
// ============================================================
//
// One search over the chats of every workspace (asleep ones too, and
// archived chats), the workspaces, recent folders not in the sidebar and
// the app's actions. "eca-desktop " (a workspace name and a space)
// scopes it to that workspace's chats; ">" lists actions only.

import { api, openWebviewRoute, postToWebview } from './api';
import type { WorkspaceInfo } from './api';
import { $$, esc, kbd, relTime } from './dom';
import type { IconName } from './icons';
import { icon } from './icons';
import type { Chat } from './state';
import { S, currentChat, currentWs, wsById } from './state';
import {
    addWorkspace, chatStatusIcon, clearCurrentChat, exportChat, newChatInCurrent, openChat, openLogs, renameCurrentChat,
    sleepIdle, toggleSidebar, togglePin, wsDot,
} from './sidebar';
import type { Overlay } from './ui';
import {
    ACT, INPUT, KEYS, closeOverlay, enterCls, focusAfterRender, hasOverlay, pushOverlay, registerOverlay, soon,
} from './ui';

interface PaletteOverlay extends Overlay {
    type: 'palette';
    query: string;
    sel: number;
    /** Scope: only this workspace's chats. */
    wsId: string | null;
}

interface PaletteItem {
    icon?: IconName;
    iconHtml?: string;
    titleHtml: string;
    sub?: string;
    right?: string;
    rightHtml?: string;
    kbd?: string;
    run: () => void;
}

interface PaletteGroup {
    title: string;
    items: PaletteItem[];
}

interface PaletteAction {
    title: string;
    icon: IconName;
    kbd?: string;
    keywords?: string;
    run: () => void;
}

/** Hooks other features install (find bar). */
export const paletteHooks: { find: () => void } = { find: () => {} };

let current: PaletteOverlay | null = null;
// What the palette shows (its last render). Clicks and Enter run these:
// chats may have changed order since (the palette only re-renders on its
// own input), and the user picked what they saw.
let shown: { query: string; wsId: string | null; items: PaletteItem[] } | null = null;

/** "eca-desktop " (a workspace name and a space) → that workspace, or null. */
function scopeOf(query: string): WorkspaceInfo | null {
    const scoped = /^(.+) $/.exec(query);
    if (!scoped) return null;
    const name = scoped[1].trim().toLowerCase();
    return S.workspaces.find((w) => w.name.toLowerCase() === name) ?? null;
}

export function openPalette(query = ''): void {
    let wsId: string | null = null;
    const ws = scopeOf(query);
    if (ws) {
        wsId = ws.id;
        query = '';
    }
    if (current && hasOverlay('palette')) {
        current.query = query;
        current.sel = 0;
        current.wsId = wsId;
    } else {
        current = { type: 'palette', query, sel: 0, wsId, onClose: () => { current = null; shown = null; } };
        pushOverlay(current);
    }
    focusAfterRender('sh-palette-input');
    soon('overlays');
}

export function togglePalette(): void {
    if (hasOverlay('palette')) closeOverlay('palette');
    else openPalette();
}

// ── Matching ──

function fuzzyScore(q: string, text: string, extra = ''): number {
    if (!q) return 1;
    const t = text.toLowerCase();
    const e = extra.toLowerCase();
    if (t.startsWith(q)) return 100;
    if (t.includes(` ${q}`)) return 85;
    if (t.includes(q)) return 70;
    if (e.includes(q)) return 45;
    const words = q.split(/\s+/).filter(Boolean);
    if (words.length > 1 && words.every((w) => t.includes(w) || e.includes(w))) return 35;
    let j = 0;
    for (const ch of t) {
        if (ch === q[j]) j++;
        if (j === q.length) return 10;
    }
    return 0;
}

function highlight(text: string, q: string): string {
    if (!q) return esc(text);
    const lower = text.toLowerCase();
    // Some characters change length when lower-cased ("İ"): indexes into
    // the lower-cased text wouldn't line up with the original.
    if (lower.length !== text.length) return esc(text);
    const i = lower.indexOf(q);
    if (i < 0) return esc(text);
    return `${esc(text.slice(0, i))}<mark>${esc(text.slice(i, i + q.length))}</mark>${esc(text.slice(i + q.length))}`;
}

function wsStatusText(ws: WorkspaceInfo): string {
    return ({ running: 'Running', starting: 'Starting…', sleeping: 'Sleeping', failed: 'Failed' } as const)[ws.status];
}

// ── Contents ──

function paletteActions(): PaletteAction[] {
    const c = currentChat();
    const w = currentWs();
    const real = !!c && !c.draft;
    const light = document.documentElement.getAttribute('data-theme') === 'light';
    const list: Array<PaletteAction | false | undefined> = [
        { title: w ? `New chat in ${w.name}` : 'New chat', icon: 'newChat', kbd: 'Mod+N', run: newChatInCurrent },
        { title: 'Add workspace (open folder)…', icon: 'folderPlus', kbd: 'Mod+O', keywords: 'session project folder', run: addWorkspace },
        { title: 'Settings', icon: 'settings', keywords: 'preferences options', run: () => openWebviewRoute('/settings') },
        { title: 'Models & providers', icon: 'cpu', keywords: 'login api key copilot anthropic openai', run: () => openWebviewRoute('/settings', { tab: 'providers' }) },
        { title: 'MCP servers', icon: 'plug', keywords: 'tools', run: () => openWebviewRoute('/settings', { tab: 'mcps' }) },
        {
            title: `Switch to ${light ? 'dark' : 'light'} theme`, icon: light ? 'moon' : 'sun', keywords: 'appearance theme color',
            run: () => { void api?.setPreferences({ theme: light ? 'dark' : 'light' }); },
        },
        {
            title: 'Appearance settings', icon: 'palette', keywords: 'theme custom themes accent color font density width system',
            run: () => openWebviewRoute('/settings', { tab: 'appearance' }),
        },
        { title: 'Toggle sidebar', icon: 'panel', kbd: 'Mod+B', run: toggleSidebar },
        real && {
            title: 'Toggle side panel', icon: 'panelRight', kbd: 'Mod+Alt+B', keywords: 'changes diff files tasks context usage',
            run: () => postToWebview('desktop/toggleSidePanel'),
        },
        real && { title: 'Find in chat', icon: 'search', kbd: 'Mod+F', run: () => paletteHooks.find() },
        real && { title: 'Rename chat', icon: 'pencil', kbd: 'F2', run: renameCurrentChat },
        real && { title: c.pinned ? 'Unpin chat' : 'Pin chat', icon: 'pin', run: () => togglePin(c) },
        real && { title: 'Export chat as Markdown', icon: 'download', kbd: 'Mod+Shift+E', run: () => exportChat(c) },
        real && { title: 'Clear messages…', icon: 'x', kbd: 'Mod+Shift+K', run: clearCurrentChat },
        w && w.status === 'running' && { title: `Restart ${w.name} server`, icon: 'refresh', keywords: 'reload', run: () => api?.restartWorkspace(w.id) },
        w && w.status === 'running' && { title: `Put ${w.name} to sleep`, icon: 'moon', keywords: 'stop server', run: () => api?.sleepWorkspace(w.id) },
        w && (w.status === 'sleeping' || w.status === 'failed') && { title: `Wake ${w.name}`, icon: 'power', keywords: 'start server', run: () => api?.wakeWorkspace(w.id) },
        { title: 'Put idle workspaces to sleep', icon: 'moon', keywords: 'memory stop servers', run: sleepIdle },
        { title: 'View logs', icon: 'scroll', keywords: 'debug server', run: openLogs },
        { title: 'Edit global config', icon: 'code', keywords: 'json config.json', run: () => openWebviewRoute('/settings', { tab: 'config' }) },
        { title: 'Keyboard shortcuts', icon: 'keyboard', kbd: 'Mod+/', run: openShortcuts },
    ];
    return list.filter((a): a is PaletteAction => !!a);
}

function chatItem(c: Chat, q: string, scoped: boolean): PaletteItem {
    const ws = wsById(c.wsId)!;
    const sub = [scoped ? '' : ws.name, c.archived ? 'archived' : '', !scoped && ws.status === 'sleeping' ? 'sleeping' : '']
        .filter(Boolean).join(' · ');
    const status = c.status === 'approval' ? 'needs approval' : c.status === 'running' ? 'running' : '';
    return {
        iconHtml: chatStatusIcon(c) || icon('message', 'sm'),
        titleHtml: highlight(c.title, q),
        sub,
        right: status || relTime(c.updatedAt || undefined),
        run: () => {
            if (c.archived) api?.setChatArchived(c.id, false);
            openChat(c.id);
        },
    };
}

function paletteGroups(o: PaletteOverlay): PaletteGroup[] {
    const raw = o.query.trim().toLowerCase();
    const actionsOnly = raw.startsWith('>');
    const q = actionsOnly ? raw.slice(1).trim() : raw;
    const groups: PaletteGroup[] = [];
    const scope = o.wsId ? wsById(o.wsId) : undefined;

    if (!actionsOnly) {
        const chats = S.chats
            .filter((c) => !c.draft && wsById(c.wsId) && (!scope || c.wsId === scope.id))
            .map((c) => ({ c, s: fuzzyScore(q, c.title, wsById(c.wsId)?.name ?? '') }))
            .filter((x) => x.s > 0)
            .sort((a, b) => (b.s - a.s) || (b.c.updatedAt - a.c.updatedAt))
            .slice(0, scope ? 50 : q ? 8 : 6)
            .map(({ c }) => chatItem(c, q, !!scope));
        if (chats.length) groups.push({ title: scope ? `Chats in ${scope.name}` : (q ? 'Chats' : 'Recent chats'), items: chats });

        if (!scope) {
            const workspaces = S.workspaces
                .map((w) => ({ w, s: fuzzyScore(q, w.name, w.path) }))
                .filter((x) => x.s > 0)
                .sort((a, b) => b.s - a.s)
                .slice(0, q ? 6 : 4)
                .map(({ w }): PaletteItem => ({
                    icon: 'folder',
                    titleHtml: highlight(w.name, q),
                    sub: w.path,
                    rightHtml: `${wsDot(w)} ${esc(wsStatusText(w))}`,
                    run: () => api?.activateWorkspace(w.id),
                }));
            const recents = q ? S.recents
                .filter((r) => !r.inSidebar)
                .map((r) => ({ r, s: fuzzyScore(q, r.name, r.displayPath ?? '') }))
                .filter((x) => x.s > 0)
                .slice(0, 4)
                .map(({ r }): PaletteItem => ({
                    icon: 'folderPlus',
                    titleHtml: highlight(r.name, q),
                    sub: [r.displayPath, 'not in the sidebar', r.chatCount ? `${r.chatCount} chat${r.chatCount === 1 ? '' : 's'}` : '']
                        .filter(Boolean).join(' · '),
                    right: 'Add',
                    run: () => api?.addWorkspace(r.uri),
                })) : [];
            if (workspaces.length || recents.length) groups.push({ title: 'Workspaces', items: [...workspaces, ...recents] });
        }
    }

    if (!scope || q) {
        const actions = paletteActions()
            .map((a) => ({ a, s: fuzzyScore(q, a.title, a.keywords ?? '') }))
            .filter((x) => x.s > 0)
            .sort((a, b) => b.s - a.s)
            .slice(0, q ? 8 : (actionsOnly ? 40 : 4))
            .map(({ a }): PaletteItem => ({ icon: a.icon, titleHtml: highlight(a.title, q), kbd: a.kbd, run: a.run }));
        if (actions.length) groups.push({ title: 'Actions', items: actions });
    }
    return groups;
}

registerOverlay('palette', (raw) => {
    const o = raw as PaletteOverlay;
    const groups = paletteGroups(o);
    const flat = groups.flatMap((g) => g.items);
    shown = { query: o.query, wsId: o.wsId, items: flat };
    if (o.sel >= flat.length) o.sel = Math.max(0, flat.length - 1);
    let idx = 0;
    const list = groups.map((g) => `<div class="pal-group">${esc(g.title)}</div>${g.items.map((it) => {
        const i = idx++;
        return `<button class="pal-item ${i === o.sel ? 'sel' : ''}" data-act="palRun" data-i="${i}">
            <span class="ic">${it.iconHtml ?? (it.icon ? icon(it.icon, 'sm') : '')}</span>
            <span class="t">${it.titleHtml}</span>
            ${it.sub ? `<span class="s">${esc(it.sub)}</span>` : ''}
            <span class="r">${it.rightHtml ?? (it.right ? esc(it.right) : '')}${kbd(it.kbd)}</span>
        </button>`;
    }).join('')}`).join('');
    const scope = o.wsId ? wsById(o.wsId) : undefined;
    const empty = o.query.trim()
        ? `No results for “${esc(o.query.trim())}”`
        : scope ? `No chats in ${esc(scope.name)} yet` : 'Nothing to show yet';
    return `<div class="sh-scrim ${enterCls(o)}">
        <div class="sh-palette" role="dialog" aria-modal="true" aria-label="Search">
            <div class="pal-input">
                ${icon('search')}
                ${scope ? `<span class="pal-scope">${icon('folder', 'xs')}${esc(scope.name)}<button class="sh-icon-btn xs" data-act="palClearScope" aria-label="Search everywhere">${icon('x', 'xs')}</button></span>` : ''}
                <input id="sh-palette-input" value="${esc(o.query)}" data-input="palette" data-keys="palette" autocomplete="off" spellcheck="false"
                    placeholder="${scope ? `Search chats in ${esc(scope.name)}…` : 'Search chats, workspaces and actions…'}">
            </div>
            <div class="pal-list" id="sh-pal-list" data-keep-scroll>${flat.length ? list : `<div class="pal-empty">${empty}</div>`}</div>
            <div class="pal-foot">
                <span>${kbd('Up')}${kbd('Down')} navigate</span><span>${kbd('Enter')} open</span>
                ${scope ? `<span>${kbd('Backspace')} search everywhere</span>` : '<span><kbd class="sh-kbd">&gt;</kbd> actions only</span>'}
                <span class="sh-spacer"></span><span>${kbd('Esc')} close</span>
            </div>
        </div>
    </div>`;
});

/**
 * The items the user is choosing from: what's on screen — unless the
 * query changed since the last render (Enter can arrive before the
 * frame-batched re-render that follows the last keystroke).
 */
function paletteItemsNow(o: PaletteOverlay): PaletteItem[] {
    if (shown && shown.query === o.query && shown.wsId === o.wsId) return shown.items;
    return paletteGroups(o).flatMap((g) => g.items);
}

function runPaletteItem(i: number): void {
    const o = current;
    if (!o) return;
    const flat = paletteItemsNow(o);
    const it = flat[Math.min(i, flat.length - 1)];
    closeOverlay('palette');
    it?.run();
}

ACT.palRun = (el) => runPaletteItem(Number(el.dataset.i));
ACT.palClearScope = () => {
    if (!current) return;
    current.wsId = null;
    current.sel = 0;
    focusAfterRender('sh-palette-input');
    soon('overlays');
};

INPUT.palette = (el) => {
    if (!current) return;
    const input = el as HTMLInputElement;
    // Typing "eca-desktop " (a workspace name and a space) scopes the
    // search to that workspace's chats, like opening it scoped.
    const ws = current.wsId ? null : scopeOf(input.value);
    if (ws) {
        current.wsId = ws.id;
        input.value = '';
    }
    current.query = input.value;
    current.sel = 0;
    soon('overlays');
};

KEYS.palette = (el, ev) => {
    const o = current;
    if (!o) return false;
    const n = paletteItemsNow(o).length;
    const move = (d: number): void => {
        if (!n) return;
        o.sel = (o.sel + d + n) % n;
        $$('#sh-layer .pal-item').forEach((b) => b.classList.toggle('sel', Number(b.dataset.i) === o.sel));
        document.querySelector(`#sh-layer .pal-item[data-i="${o.sel}"]`)?.scrollIntoView({ block: 'nearest' });
    };
    if (ev.key === 'ArrowDown' || (ev.key === 'n' && ev.ctrlKey)) {
        ev.preventDefault();
        move(1);
        return true;
    }
    if (ev.key === 'ArrowUp' || (ev.key === 'p' && ev.ctrlKey)) {
        ev.preventDefault();
        move(-1);
        return true;
    }
    if (ev.key === 'Enter') {
        ev.preventDefault();
        runPaletteItem(o.sel);
        return true;
    }
    if (ev.key === 'Backspace' && !(el as HTMLInputElement).value && o.wsId) {
        ev.preventDefault();
        ACT.palClearScope(el, ev as unknown as MouseEvent);
        return true;
    }
    return false;
};

document.addEventListener('mousemove', (ev) => {
    const b = (ev.target as Element | null)?.closest?.<HTMLElement>('#sh-layer .pal-item');
    if (!b || !current) return;
    const i = Number(b.dataset.i);
    if (current.sel !== i) {
        current.sel = i;
        $$('#sh-layer .pal-item.sel').forEach((x) => x.classList.remove('sel'));
        b.classList.add('sel');
    }
});

// ── Keyboard shortcut sheet ──

const SHORTCUTS: Array<{ group: string; items: Array<[string, string]> }> = [
    {
        group: 'General',
        items: [
            ['Search chats, workspaces & actions', 'Mod+K'], ['Settings', 'Mod+,'], ['Keyboard shortcuts', 'Mod+/'], ['Toggle sidebar', 'Mod+B'],
            ['Toggle side panel (changes, tasks, context)', 'Mod+Alt+B'],
        ],
    },
    {
        group: 'Workspaces & chats',
        items: [
            ['New chat in the current workspace', 'Mod+N'], ['Add workspace (open folder)', 'Mod+O'], ['Next / previous chat', 'Ctrl+Tab'],
            ['Jump to chat 1–9', 'Mod+1'], ['Rename chat', 'F2'], ['Export chat', 'Mod+Shift+E'],
        ],
    },
    {
        group: 'Moving around',
        items: [
            ['Next / previous area (sidebar, messages, composer, side panel)', 'F6 Shift+F6'],
            ['Sidebar: walk workspaces and chats', 'Up Down'], ['Sidebar: unfold / fold a workspace', 'Right Left'],
            ['Sidebar: a row’s menu', 'Shift+F10'],
        ],
    },
    {
        group: 'In a chat',
        items: [
            ['Find in chat', 'Mod+F'], ['Focus the composer', 'Mod+L'], ['Send', 'Enter'], ['New line', 'Shift+Enter'],
            ['Stop ECA', 'Esc'], ['Commands · context', '/'], ['Open a file the chat names in your editor', 'Mod+Click'],
        ],
    },
    {
        group: 'Messages',
        items: [
            ['From the composer: the last message', 'Mod+Up'], ['Previous / next message', 'Up Down'],
            ['First / last loaded message', 'Home End'], ['Open a card · a prompt’s actions', 'Enter'], ['Back to the composer', 'Esc'],
        ],
    },
    {
        group: 'Approvals',
        items: [['Approve', 'Enter'], ['Approve & remember', 'Shift+Enter'], ['Reject', 'Esc']],
    },
];

/** Column of the sheet each group goes in. */
const LEFT_GROUPS = new Set(['General', 'Workspaces & chats', 'Moving around']);

export function openShortcuts(): void {
    if (hasOverlay('shortcuts')) {
        closeOverlay('shortcuts');
        return;
    }
    pushOverlay({ type: 'shortcuts' });
}

registerOverlay('shortcuts', (o) => {
    // "Up Down": several keys for one line.
    const keys = (k: string): string => k === '/'
        ? '<span class="kbds"><kbd class="sh-kbd">/</kbd><kbd class="sh-kbd">@</kbd></span>'
        : `<span class="kbds">${k.split(' ').map(kbd).join('')}</span>`;
    const col = (gs: typeof SHORTCUTS): string => gs.map((g) => `<div class="kgroup">${esc(g.group)}</div>${g.items.map(([label, k]) =>
        `<div class="krow"><span>${esc(label)}</span>${keys(k)}</div>`).join('')}`).join('');
    return `<div class="sh-scrim ${enterCls(o)}">
        <div class="sh-modal sh-sheet" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts">
            <div class="sh-modal-head"><h2>Keyboard shortcuts</h2><button class="sh-icon-btn sm" data-act="overlayClose" aria-label="Close">${icon('x')}</button></div>
            <div class="cols"><div>${col(SHORTCUTS.filter((g) => LEFT_GROUPS.has(g.group)))}</div><div>${col(SHORTCUTS.filter((g) => !LEFT_GROUPS.has(g.group)))}</div></div>
        </div>
    </div>`;
});
