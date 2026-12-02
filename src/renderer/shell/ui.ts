// ============================================================
// Shell — UI kit: render loop, event delegation, menus,
// tooltips, toasts and modal overlays
// ============================================================
//
// Views render HTML strings into their host element; interaction goes
// through delegated listeners keyed on data attributes:
//   data-act="name"    click        → ACT[name](el, ev)
//   data-ctx="name"    contextmenu  → CTX[name](el, ev)
//   data-input="name"  input        → INPUT[name](el, ev)
//   data-keys="name"   keydown      → KEYS[name](el, ev) (true = handled)
//   data-change="name" change       → CHANGE[name](el, ev)
// Every class is `sh-` prefixed: the eca-webview shares this document
// and has its own generic class names (.icon-btn, .spinner, …).

import { $, $$, esc, kbd } from './dom';
import type { IconName } from './icons';
import { icon } from './icons';

type Handler<E extends Event = Event> = (el: HTMLElement, ev: E) => void;

export const ACT: Record<string, Handler<MouseEvent>> = {};
export const CTX: Record<string, Handler<MouseEvent>> = {};
export const INPUT: Record<string, Handler<Event>> = {};
export const KEYS: Record<string, (el: HTMLElement, ev: KeyboardEvent) => boolean> = {};
export const CHANGE: Record<string, Handler<Event>> = {};
/** Global shortcuts, tried in order; return true when handled. */
export const GLOBAL_KEYS: Array<(ev: KeyboardEvent) => boolean> = [];

// ── Render orchestration ──

export type RenderPart = 'sidebar' | 'main' | 'overlays';
const RENDERERS: Partial<Record<RenderPart, () => void>> = {};
const dirty = new Set<RenderPart>();
let queued = false;
let pendingFocusId: string | null = null;
/** Run after every render pass (e.g. to re-attach a persistent canvas). */
export const AFTER_RENDER: Array<() => void> = [];

export function registerRenderer(part: RenderPart, fn: () => void): void {
    RENDERERS[part] = fn;
}

/** Schedule a re-render of some parts (all when none given) on the next frame. */
export function soon(...parts: RenderPart[]): void {
    (parts.length ? parts : (Object.keys(RENDERERS) as RenderPart[])).forEach((p) => dirty.add(p));
    if (!queued) {
        queued = true;
        requestAnimationFrame(flush);
    }
}

/** Re-render everything right now. */
export function renderNow(): void {
    (Object.keys(RENDERERS) as RenderPart[]).forEach((p) => dirty.add(p));
    flush();
}

/** Focus the element with this id after the next render. */
export function focusAfterRender(id: string): void {
    pendingFocusId = id;
}

function flush(): void {
    queued = false;
    const parts = Array.from(dirty);
    dirty.clear();
    // Phase-lock looping animations to the wall clock so re-rendered
    // spinners/pulses keep turning smoothly instead of restarting.
    const now = Date.now();
    const root = document.documentElement.style;
    root.setProperty('--sh-t-spin', `-${now % 800}ms`);
    root.setProperty('--sh-t-pulse', `-${now % 1600}ms`);
    preserveFocus(() => {
        for (const p of parts) RENDERERS[p]?.();
    });
    for (const fn of AFTER_RENDER) fn();
    if (tipTarget && !tipTarget.isConnected) hideTip();
    if (pendingFocusId) {
        const el = document.getElementById(pendingFocusId) as HTMLInputElement | null;
        pendingFocusId = null;
        if (el) {
            el.focus({ preventScroll: true });
            if (el.dataset.selectAll !== undefined && typeof el.select === 'function') el.select();
        }
    }
}

/** Re-rendering replaces nodes: keep the focused input (and its caret) across renders. */
function preserveFocus(fn: () => void): void {
    const a = document.activeElement as HTMLInputElement | null;
    const id = a && a !== document.body ? a.id : '';
    let start: number | null = null;
    let end: number | null = null;
    if (id && (a!.tagName === 'INPUT' || a!.tagName === 'TEXTAREA')) {
        try {
            start = a!.selectionStart;
            end = a!.selectionEnd;
        } catch { /* not a text input */ }
    }
    fn();
    if (!id) return;
    const n = document.getElementById(id) as HTMLInputElement | null;
    if (n && n !== document.activeElement) {
        n.focus({ preventScroll: true });
        if (start !== null && typeof n.setSelectionRange === 'function') {
            try { n.setSelectionRange(start, end); } catch { /* ignore */ }
        }
    }
}

// ── Event delegation ──

function closestData(target: EventTarget | null, attr: string): HTMLElement | null {
    const el = target as Element | null;
    return el && typeof el.closest === 'function' ? el.closest<HTMLElement>(`[data-${attr}]`) : null;
}

/** Only the shell's own DOM takes part in delegation (never the webview in #root). */
function inShell(el: Element): boolean {
    return !el.closest('#root');
}

export function installDelegation(): void {
    document.addEventListener('click', (ev) => {
        const el = closestData(ev.target, 'act');
        if (!el || !inShell(el) || (el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') return;
        const fn = ACT[el.dataset.act!];
        if (fn) {
            if (el.tagName === 'A') ev.preventDefault();
            fn(el, ev);
        }
    });
    document.addEventListener('contextmenu', (ev) => {
        const el = closestData(ev.target, 'ctx');
        if (!el || !inShell(el)) return;
        const fn = CTX[el.dataset.ctx!];
        if (fn) {
            ev.preventDefault();
            fn(el, ev);
        }
    });
    document.addEventListener('input', (ev) => {
        const el = closestData(ev.target, 'input');
        if (el && inShell(el)) INPUT[el.dataset.input!]?.(el, ev);
    });
    document.addEventListener('change', (ev) => {
        const el = closestData(ev.target, 'change');
        if (el && inShell(el)) CHANGE[el.dataset.change!]?.(el, ev);
    });
    // 1. An open menu owns the keys it uses (arrows, Enter, Esc), ahead of
    // everything else in the document — the webview's prompt included,
    // whose Esc would also stop ECA and Enter send the draft.
    window.addEventListener('keydown', (ev) => {
        if (MENU && menuKeydown(ev)) ev.stopImmediatePropagation();
    }, true);
    document.addEventListener('keydown', (ev) => {
        // 2. Element handlers — but not behind an open modal (Esc must close it).
        const el = closestData(ev.target, 'keys');
        const behindOverlay = overlays.length > 0 && !(ev.target as Element).closest?.('#sh-overlays');
        if (el && inShell(el) && !behindOverlay) {
            const fn = KEYS[el.dataset.keys!];
            if (fn && fn(el, ev)) return;
        }
        // 3. Global shortcuts.
        for (const h of GLOBAL_KEYS) {
            if (h(ev)) return;
        }
    });
    document.addEventListener('mousedown', (ev) => {
        suppressMenuKey = null;
        const target = ev.target as Element;
        if (MENU && !target.closest('.sh-menu')) {
            // Clicking the trigger of the open menu closes it (not close-then-reopen).
            const trigger = closestData(target, 'act');
            const key = trigger ? menuKeyFor(trigger) : null;
            if (key && key === MENU.triggerKey) suppressMenuKey = key;
            closeMenu();
        }
        if (target.classList?.contains('sh-scrim')) {
            const top = topOverlay();
            if (top && top.dismissable !== false) closeOverlay();
        }
    }, true);
    window.addEventListener('resize', () => {
        closeMenu();
        hideTip();
    });
    installTooltips();
}

// ── Menus ──

export interface MenuItem {
    /** Stable name for code that adjusts a menu built elsewhere. */
    id?: string;
    label?: string;
    desc?: string;
    icon?: IconName;
    iconHtml?: string;
    kbd?: string;
    right?: string;
    danger?: boolean;
    disabled?: boolean;
    checked?: boolean;
    sep?: boolean;
    header?: string;
    /** Extra text the filter box matches (e.g. the group an item is listed under). */
    search?: string;
    /** Keep the menu open after running. */
    keep?: boolean;
    act?: () => void;
}

export interface MenuOptions {
    key?: string;
    side?: 'bottom' | 'top' | 'right';
    align?: 'start' | 'end';
    width?: number;
    /** Render a leading check column (radio-like menus). */
    checks?: boolean;
    /** Placeholder of a filter box at the top. */
    search?: string;
    /** Sidebar row to highlight while the menu is open. */
    menuFor?: string;
    onClose?: () => void;
}

/** A rectangle in viewport coordinates (e.g. a webview button's bounds). */
export interface AnchorRect {
    left: number;
    top: number;
    right: number;
    bottom: number;
}

/** Where a menu opens: next to an element or rectangle, or at a point (context menus). */
export type MenuAnchor = Element | AnchorRect | { x: number; y: number };

function isRect(a: MenuAnchor): a is AnchorRect {
    return !(a instanceof Element) && 'left' in a && 'bottom' in a;
}

interface OpenMenu {
    anchor: MenuAnchor;
    /**
     * An element anchor's bounds when the menu opened: re-renders replace
     * the element (a detached one measures 0×0 at the top-left corner), so
     * redraws (arrow keys, filtering) fall back to this.
     */
    anchorRect: AnchorRect | null;
    items: MenuItem[];
    opts: MenuOptions;
    sel: number;
    query: string;
    triggerKey: string | null;
}

function rectOf(el: Element): AnchorRect {
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
}

let MENU: OpenMenu | null = null;
let suppressMenuKey: string | null = null;
const menuForListeners: Array<(key: string | null) => void> = [];

/** Notified when the row a menu belongs to changes (to highlight it). */
export function onMenuForChange(cb: (key: string | null) => void): void {
    menuForListeners.push(cb);
}

function menuKeyFor(el: HTMLElement): string {
    return el.dataset.menuKey || `${el.dataset.act}:${el.dataset.id || ''}`;
}

export function openMenu(anchor: MenuAnchor, items: MenuItem[], opts: MenuOptions = {}): void {
    const key = opts.key ?? (anchor instanceof HTMLElement ? menuKeyFor(anchor) : null);
    if (key && suppressMenuKey === key) {
        suppressMenuKey = null;
        return;
    }
    closeMenu();
    hideTip();
    // Pickers open on their current choice (scrolled into view, and
    // where arrow keys start from).
    const sel = items.findIndex((it) => it.checked && !it.disabled && !it.sep && !it.header);
    const anchorRect = anchor instanceof Element ? rectOf(anchor) : null;
    MENU = { anchor, anchorRect, items, opts, sel, query: '', triggerKey: key };
    if (opts.menuFor) menuForListeners.forEach((cb) => cb(opts.menuFor!));
    drawMenu(true);
}

function visibleMenuItems(): MenuItem[] {
    if (!MENU) return [];
    const q = MENU.query.trim().toLowerCase();
    if (!q) return MENU.items;
    return MENU.items.filter((it) => !it.sep && !it.header
        && `${it.label ?? ''} ${it.desc ?? ''} ${it.right ?? ''} ${it.search ?? ''}`.toLowerCase().includes(q));
}

function firstSelectable(items: MenuItem[]): number {
    return items.findIndex((it) => !it.sep && !it.header && !it.disabled);
}

function drawMenu(first = false): void {
    if (!MENU) return;
    const host = $('#sh-menus')!;
    const items = visibleMenuItems();
    const o = MENU.opts;
    const rows = items.map((it, i) => {
        if (it.sep) return '<div class="sh-menu-sep"></div>';
        if (it.header) return `<div class="sh-menu-label">${esc(it.header)}</div>`;
        const cls = ['sh-menu-item', it.danger ? 'danger' : '', i === MENU!.sel ? 'sel' : ''].join(' ');
        const lead = it.iconHtml
            ?? (it.icon ? icon(it.icon) : (o.checks ? `<span class="sh-menu-check">${it.checked ? icon('check', 'check') : ''}</span>` : ''));
        const right = it.right || it.kbd || (it.checked && !o.checks)
            ? `<span class="mi-r">${it.right ? esc(it.right) : ''}${kbd(it.kbd)}${it.checked && !o.checks ? icon('check', 'check sm') : ''}</span>`
            : '';
        return `<button class="${cls}" data-mi="${i}" ${it.disabled ? 'disabled' : ''}>${lead}
            <span class="mi-txt"><span class="mi-t">${esc(it.label)}</span>${it.desc ? `<span class="mi-d">${esc(it.desc)}</span>` : ''}</span>${right}</button>`;
    }).join('');
    const empty = items.length === 0 ? '<div class="sh-menu-label sh-menu-empty">No matches</div>' : '';
    const search = o.search
        ? `<div class="sh-menu-search"><input id="sh-menu-search" placeholder="${esc(o.search)}" value="${esc(MENU.query)}" autocomplete="off" spellcheck="false"></div>`
        : '';
    const prevScroll = host.querySelector('.sh-menu-scroll')?.scrollTop ?? 0;
    host.innerHTML = `<div class="sh-menu ${first ? 'enter' : ''}" style="${o.width ? `width:${o.width}px;` : ''}visibility:hidden" role="menu">${search}<div class="sh-menu-scroll">${rows}${empty}</div></div>`;
    const m = host.firstElementChild as HTMLElement;
    if (!first) m.querySelector('.sh-menu-scroll')!.scrollTop = prevScroll;
    positionMenu(m);
    m.style.visibility = '';
    m.addEventListener('click', (ev) => {
        const b = (ev.target as Element).closest<HTMLElement>('[data-mi]');
        if (b) runMenuItem(visibleMenuItems()[Number(b.dataset.mi)]);
    });
    m.addEventListener('mousemove', (ev) => {
        const b = (ev.target as Element).closest<HTMLElement>('[data-mi]');
        if (b && MENU && Number(b.dataset.mi) !== MENU.sel) {
            MENU.sel = Number(b.dataset.mi);
            $$('.sh-menu-item.sel', m).forEach((x) => x.classList.remove('sel'));
            b.classList.add('sel');
        }
    });
    const si = $<HTMLInputElement>('#sh-menu-search', m);
    if (si) {
        si.addEventListener('input', () => {
            if (!MENU) return;
            MENU.query = si.value;
            MENU.sel = firstSelectable(visibleMenuItems());
            drawMenu();
        });
        si.focus();
        si.setSelectionRange(si.value.length, si.value.length);
    }
    m.querySelector('.sh-menu-item.sel')?.scrollIntoView({ block: 'nearest' });
}

function positionMenu(m: HTMLElement): void {
    if (!MENU) return;
    const o = MENU.opts;
    const mw = m.offsetWidth;
    const mh = m.offsetHeight;
    let x: number;
    let y: number;
    if (MENU.anchor instanceof Element || isRect(MENU.anchor)) {
        const r = MENU.anchor instanceof Element
            ? (MENU.anchor.isConnected ? MENU.anchor.getBoundingClientRect() : MENU.anchorRect!)
            : MENU.anchor;
        if (o.side === 'right') {
            x = r.right + 6;
            y = r.top - 4;
        } else {
            x = o.align === 'end' ? r.right - mw : r.left;
            const below = r.bottom + 4;
            const above = r.top - 4 - mh;
            y = o.side === 'top'
                ? (above >= 8 ? above : below)
                : (below + mh <= innerHeight - 8 ? below : Math.max(8, above));
        }
    } else {
        const point = MENU.anchor as { x: number; y: number };
        x = point.x;
        y = point.y;
    }
    m.style.left = `${Math.max(8, Math.min(x, innerWidth - mw - 8))}px`;
    m.style.top = `${Math.max(8, Math.min(y, innerHeight - mh - 8))}px`;
}

function runMenuItem(it: MenuItem | undefined): void {
    if (!it || it.disabled || it.sep || it.header) return;
    if (!it.keep) closeMenu();
    it.act?.();
}

export function closeMenu(): void {
    if (!MENU) return;
    const had = MENU.opts.menuFor;
    const onClose = MENU.opts.onClose;
    MENU = null;
    $('#sh-menus')!.innerHTML = '';
    if (had) menuForListeners.forEach((cb) => cb(null));
    onClose?.();
}

function menuKeydown(ev: KeyboardEvent): boolean {
    if (!MENU) return false;
    const items = visibleMenuItems();
    const move = (d: number): void => {
        if (!MENU || !items.length) return;
        let i = MENU.sel;
        for (let n = 0; n < items.length; n++) {
            i = (i + d + items.length) % items.length;
            const it = items[i];
            if (!it.sep && !it.header && !it.disabled) break;
        }
        MENU.sel = i;
        drawMenu();
    };
    if (ev.key === 'Escape') {
        ev.preventDefault();
        closeMenu();
        return true;
    }
    if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        move(1);
        return true;
    }
    if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        move(-1);
        return true;
    }
    if (ev.key === 'Enter') {
        ev.preventDefault();
        runMenuItem(items[MENU.sel] ?? (MENU.opts.search ? items[firstSelectable(items)] : undefined));
        return true;
    }
    if (ev.key === 'Tab') {
        closeMenu();
        return false;
    }
    return !!MENU.opts.search; // typing goes to the filter box; swallow global shortcuts
}

// ── Tooltips ──
//   data-tip="text"  data-kbd="Mod+K"  data-tip-side="right"

let tipTimer: ReturnType<typeof setTimeout> | null = null;
let tipTarget: HTMLElement | null = null;

function installTooltips(): void {
    document.addEventListener('mouseover', (ev) => {
        const t = closestData(ev.target, 'tip');
        if (t === tipTarget) return;
        hideTip();
        if (!t || !inShell(t)) return;
        tipTarget = t;
        tipTimer = setTimeout(() => showTip(t), 420);
    });
    document.addEventListener('mousedown', () => hideTip(), true);
    document.addEventListener('scroll', () => hideTip(), true);
}

function showTip(t: HTMLElement): void {
    if (!t.isConnected || (MENU && !t.closest('.sh-menu'))) return;
    const tip = $('#sh-tooltip')!;
    tip.innerHTML = `<span>${esc(t.dataset.tip)}</span>${kbd(t.dataset.kbd)}`;
    tip.hidden = false;
    const r = t.getBoundingClientRect();
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    let x = r.left + r.width / 2 - tw / 2;
    let y = r.bottom + 6;
    if (t.dataset.tipSide === 'right') {
        x = r.right + 8;
        y = r.top + r.height / 2 - th / 2;
    }
    if (y + th > innerHeight - 6) y = r.top - th - 6;
    tip.style.left = `${Math.max(6, Math.min(x, innerWidth - tw - 6))}px`;
    tip.style.top = `${y}px`;
}

export function hideTip(): void {
    if (tipTimer) clearTimeout(tipTimer);
    tipTimer = null;
    tipTarget = null;
    const tip = $('#sh-tooltip');
    if (tip) tip.hidden = true;
}

// ── Toasts ──

export interface ToastAction {
    label: string;
    act?: () => void;
}

export interface ToastOptions {
    kind?: '' | 'ok' | 'approval' | 'danger' | 'accent';
    icon?: IconName;
    /** Plain text (escaped). */
    title: string;
    text?: string;
    actions?: ToastAction[];
    /** ms; 0 = sticky. */
    timeout?: number;
    /** Show a countdown bar (undo windows). */
    timer?: boolean;
    /** Called when it goes away without one of its actions being used. */
    onExpire?: () => void;
}

interface Toast extends ToastOptions {
    id: number;
    created: number;
    shown?: boolean;
    handle?: ReturnType<typeof setTimeout>;
    /** ms left before it expires, as of `armedAt` (or while paused). */
    remaining: number;
    /** When its countdown last (re)started; null while paused / sticky. */
    armedAt: number | null;
}

const MAX_TOASTS = 4;
const toasts: Toast[] = [];
let toastSeq = 1;
// Hovering the toasts pauses the informational ones (time to read and
// reach a button). Undo toasts keep counting: their action happens on
// main's clock, so pausing them would make "Undo" lie.
let toastsHovered = false;
let toastHoverInstalled = false;

function armToast(t: Toast): void {
    if (!t.timeout || t.handle || (toastsHovered && !t.timer)) return;
    t.armedAt = Date.now();
    t.handle = setTimeout(() => expireToast(t.id), t.remaining);
}

function pauseToast(t: Toast): void {
    if (!t.handle || t.armedAt === null) return;
    clearTimeout(t.handle);
    t.handle = undefined;
    t.remaining = Math.max(0, t.remaining - (Date.now() - t.armedAt));
    t.armedAt = null;
}

function expireToast(id: number): void {
    const t = toasts.find((x) => x.id === id);
    if (!t) return;
    dismissToast(id);
    t.onExpire?.();
}

function installToastHover(host: HTMLElement): void {
    if (toastHoverInstalled) return;
    toastHoverInstalled = true;
    host.addEventListener('mouseenter', () => {
        toastsHovered = true;
        toasts.filter((t) => !t.timer).forEach(pauseToast);
    });
    host.addEventListener('mouseleave', () => {
        toastsHovered = false;
        toasts.forEach(armToast);
    });
}

/**
 * Screen readers hear each new toast once — the toast list itself is
 * redrawn as a whole, so it can't be a live region. Failures interrupt
 * (assertive), the rest waits its turn (polite).
 */
function announceToast(opts: ToastOptions): void {
    const urgent = opts.kind === 'danger';
    const id = urgent ? 'sh-live-alert' : 'sh-live-status';
    let el = document.getElementById(id);
    if (!el) {
        el = document.createElement('div');
        el.id = id;
        el.className = 'sh-sr-only';
        el.setAttribute('role', urgent ? 'alert' : 'status');
        el.setAttribute('aria-live', urgent ? 'assertive' : 'polite');
        document.body.appendChild(el);
    }
    const text = [opts.title, opts.text].filter(Boolean).join('. ');
    const host = el;
    host.textContent = '';
    window.setTimeout(() => { host.textContent = text; }, 60);
}

export function toast(opts: ToastOptions): number {
    announceToast(opts);
    const t: Toast = {
        kind: '', icon: 'info', text: '', actions: [], timeout: 6000, ...opts,
        id: toastSeq++, created: Date.now(), remaining: 0, armedAt: null,
    };
    t.remaining = t.timeout ?? 0;
    toasts.push(t);
    while (toasts.length > MAX_TOASTS) {
        // Make room, dropping the oldest toast without an undo window first.
        const i = toasts.findIndex((x) => !x.timer && x !== t);
        const [old] = toasts.splice(i >= 0 ? i : 0, 1);
        if (old.handle) clearTimeout(old.handle);
        old.onExpire?.();
    }
    drawToasts();
    armToast(t);
    return t.id;
}

export function dismissToast(id: number): void {
    const i = toasts.findIndex((t) => t.id === id);
    if (i < 0) return;
    const [t] = toasts.splice(i, 1);
    if (t.handle) clearTimeout(t.handle);
    t.handle = undefined;
    if (toasts.length === 0) toastsHovered = false;
    drawToasts();
}

function drawToasts(): void {
    const host = $('#sh-toasts');
    if (!host) return;
    installToastHover(host);
    host.innerHTML = toasts.map((t) => `
        <div class="sh-toast ${t.kind ?? ''} ${t.shown ? '' : 'enter'}">
            <span class="t-ic">${icon(t.icon ?? 'info')}</span>
            <div class="t-body">
                <div class="t-title">${esc(t.title)}</div>
                ${t.text ? `<div class="t-text">${esc(t.text)}</div>` : ''}
                ${t.actions?.length ? `<div class="t-actions">${t.actions.map((a, i) =>
                    `<button class="sh-btn sm ${i === 0 ? 'primary' : ''}" data-act="toastAction" data-toast="${t.id}" data-i="${i}">${esc(a.label)}</button>`).join('')}</div>` : ''}
            </div>
            <button class="sh-icon-btn xs t-close" data-act="toastClose" data-toast="${t.id}" aria-label="Dismiss">${icon('x')}</button>
            ${t.timer && t.timeout ? `<span class="t-timer" style="animation-duration:${t.timeout}ms;animation-delay:-${Date.now() - t.created}ms"></span>` : ''}
        </div>`).join('');
    toasts.forEach((t) => { t.shown = true; });
}

ACT.toastAction = (el) => {
    const t = toasts.find((x) => x.id === Number(el.dataset.toast));
    if (!t) return;
    const a = t.actions?.[Number(el.dataset.i)];
    dismissToast(t.id);
    a?.act?.();
};

ACT.toastClose = (el) => {
    const t = toasts.find((x) => x.id === Number(el.dataset.toast));
    dismissToast(Number(el.dataset.toast));
    t?.onExpire?.();
};

// ── Modal overlays ──

export interface Overlay {
    type: string;
    /** Clicking the scrim / pressing Esc closes it (default true). */
    dismissable?: boolean;
    onClose?: () => void;
    mounted?: boolean;
    [key: string]: unknown;
}

const overlays: Overlay[] = [];
const OVERLAY_RENDERERS: Record<string, (o: Overlay) => string> = {};
/** What had focus before the first overlay opened (given back when the last one closes). */
let focusBeforeOverlays: HTMLElement | null = null;

export function registerOverlay(type: string, render: (o: Overlay) => string): void {
    OVERLAY_RENDERERS[type] = render;
}

/**
 * Overlays are modal: while one is open the window behind it (`#app`:
 * sidebar, empty state, the webview) is inert — no focus, no clicks — and
 * keys go to the overlay layer, never to the page (so Enter can't answer
 * a pending tool call behind a dialog).
 */
function syncModality(): void {
    document.getElementById('app')?.toggleAttribute('inert', overlays.length > 0);
    if (overlays.length > 0) return;
    const back = focusBeforeOverlays;
    focusBeforeOverlays = null;
    if (back?.isConnected && !back.closest('[inert]')) back.focus({ preventScroll: true });
}

export function pushOverlay(o: Overlay): void {
    closeMenu();
    // Move focus out of the page behind the modal.
    const a = document.activeElement as HTMLElement | null;
    if (overlays.length === 0) focusBeforeOverlays = a && a !== document.body ? a : null;
    if (a && a !== document.body && !a.closest('#sh-overlays')) a.blur();
    overlays.push(o);
    syncModality();
    soon('overlays');
}

export function closeOverlay(type?: string): void {
    let o: Overlay | undefined;
    if (type) {
        const i = overlays.map((x) => x.type).lastIndexOf(type);
        if (i >= 0) [o] = overlays.splice(i, 1);
    } else {
        o = overlays.pop();
    }
    o?.onClose?.();
    syncModality();
    soon('overlays');
}

export function topOverlay(): Overlay | null {
    return overlays[overlays.length - 1] ?? null;
}

export function hasOverlay(type?: string): boolean {
    return type ? overlays.some((o) => o.type === type) : overlays.length > 0;
}

/** Entrance animations only on first mount (overlays re-render on every keystroke). */
export function enterCls(o: Overlay): string {
    return o.mounted ? '' : 'enter';
}

registerRenderer('overlays', () => {
    const host = $('#sh-overlays');
    if (!host) return;
    const keep: Record<string, number> = {};
    $$('[data-keep-scroll]', host).forEach((el) => { keep[el.id] = el.scrollTop; });
    host.innerHTML = overlays.map((o) => OVERLAY_RENDERERS[o.type]?.(o) ?? '').join('');
    for (const [id, top] of Object.entries(keep)) {
        const el = document.getElementById(id);
        if (el) el.scrollTop = top;
    }
    overlays.forEach((o) => { o.mounted = true; });
    // Keep focus in the overlay layer (a field the overlay focuses after
    // this render wins): with nothing focused, keys would reach the page.
    host.tabIndex = -1;
    if (overlays.length > 0 && !host.contains(document.activeElement)) host.focus({ preventScroll: true });
});

ACT.overlayClose = () => closeOverlay();

GLOBAL_KEYS.push((ev) => {
    const top = topOverlay();
    if (ev.key === 'Escape' && top && top.dismissable !== false) {
        ev.preventDefault();
        closeOverlay();
        return true;
    }
    return false;
});

// Confirm dialog

export interface ConfirmOptions {
    title: string;
    /** Trusted HTML (callers escape interpolated values). */
    body: string;
    confirmLabel?: string;
    danger?: boolean;
    onConfirm: () => void;
    /** Closed without confirming (Cancel, Esc, a click outside). */
    onClose?: () => void;
    /** A third way out, from a `data-act="confirmAlt"` control in the body. */
    onAlt?: () => void;
}

export function confirmDialog(opts: ConfirmOptions): void {
    pushOverlay({ type: 'confirm', ...opts });
    focusAfterRender('sh-confirm-ok');
}

registerOverlay('confirm', (o) => `
    <div class="sh-scrim center ${enterCls(o)}">
        <div class="sh-modal" style="width:min(460px,92vw)" role="dialog" aria-modal="true">
            <div class="sh-modal-head"><h2>${esc(o.title)}</h2></div>
            <div class="sh-modal-body">${o.body as string}</div>
            <div class="sh-modal-foot">
                <button class="sh-btn" data-act="overlayClose">Cancel</button>
                <button class="sh-btn ${o.danger ? 'danger-solid' : 'primary'}" id="sh-confirm-ok" data-act="confirmOk">${esc((o.confirmLabel as string) ?? 'Confirm')}</button>
            </div>
        </div>
    </div>`);

ACT.confirmOk = () => {
    const o = topOverlay();
    if (!o || o.type !== 'confirm') return;
    overlays.pop();
    syncModality();
    soon('overlays');
    (o.onConfirm as (() => void) | undefined)?.();
};

ACT.confirmAlt = () => {
    const o = topOverlay();
    if (!o || o.type !== 'confirm') return;
    overlays.pop();
    syncModality();
    soon('overlays');
    (o.onAlt as (() => void) | undefined)?.();
};
