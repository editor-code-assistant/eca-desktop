// ============================================================
// Shell — find in chat (Mod+F, #8)
// ============================================================
//
// A small bar over the chat. Matches in the transcript are painted with
// the CSS Custom Highlight API, so the React-owned DOM of the webview is
// never touched; a MutationObserver re-runs the search while the chat
// streams or another chat is opened.

import { $, esc } from './dom';
import { icon } from './icons';
import { currentChat } from './state';
import { ACT, INPUT, KEYS } from './ui';

const MAX_MATCHES = 2000;
const HL_ALL = 'eca-find';
const HL_CURRENT = 'eca-find-current';

const F = {
    open: false,
    query: '',
    index: 0,
    ranges: [] as Range[],
};

let observer: MutationObserver | null = null;
let researchTimer: ReturnType<typeof setTimeout> | null = null;

function transcript(): HTMLElement | null {
    return document.querySelector<HTMLElement>('#root .messages-container');
}

function bar(): HTMLElement {
    let el = document.getElementById('sh-findbar');
    if (!el) {
        el = document.createElement('div');
        el.id = 'sh-findbar';
        el.className = 'sh-findbar';
        el.hidden = true;
        el.setAttribute('role', 'search');
        document.getElementById('sh-layer')?.appendChild(el);
    }
    return el;
}

/** Below the chat's top bar, at the right of the chat area. */
function place(el: HTMLElement): void {
    const top = document.querySelector('#root .desktop-topbar')?.getBoundingClientRect();
    const area = document.querySelector('.app-content')?.getBoundingClientRect();
    el.style.top = `${Math.round((top ? top.bottom : (area?.top ?? 0) + 48) + 8)}px`;
    el.style.right = `${Math.round(area ? innerWidth - area.right + 18 : 18)}px`;
}

function render(): void {
    const el = bar();
    if (!F.open) {
        el.hidden = true;
        el.innerHTML = '';
        return;
    }
    el.hidden = false;
    el.innerHTML = `${icon('search', 'sm')}
        <input id="sh-find-input" placeholder="Find in this chat" value="${esc(F.query)}" data-input="find" data-keys="find" spellcheck="false" autocomplete="off" aria-label="Find in this chat">
        <span class="count" id="sh-find-count" aria-live="polite"></span>
        <button class="sh-icon-btn xs" data-act="findPrev" data-tip="Previous" data-kbd="Shift+Enter" aria-label="Previous match">${icon('chevUp')}</button>
        <button class="sh-icon-btn xs" data-act="findNext" data-tip="Next" data-kbd="Enter" aria-label="Next match">${icon('chevDown')}</button>
        <button class="sh-icon-btn xs" data-act="findClose" data-tip="Close" data-kbd="Esc" aria-label="Close">${icon('x')}</button>`;
    place(el);
}

function updateCount(): void {
    const el = $('#sh-find-count');
    if (!el) return;
    if (!F.query.trim()) el.textContent = '';
    else el.textContent = F.ranges.length ? `${F.index + 1} of ${F.ranges.length}${F.ranges.length >= MAX_MATCHES ? '+' : ''}` : 'No results';
}

function collectRanges(root: HTMLElement, q: string): Range[] {
    const ranges: Range[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode: (node) => {
            if (!node.nodeValue || !node.nodeValue.toLowerCase().includes(q)) return NodeFilter.FILTER_REJECT;
            const parent = node.parentElement;
            // Hidden (display: none) text can't be shown.
            if (!parent || parent.offsetParent === null) return NodeFilter.FILTER_REJECT;
            return NodeFilter.FILTER_ACCEPT;
        },
    });
    while (walker.nextNode() && ranges.length < MAX_MATCHES) {
        const node = walker.currentNode as Text;
        const lower = node.nodeValue!.toLowerCase();
        let i = lower.indexOf(q);
        while (i >= 0 && ranges.length < MAX_MATCHES) {
            const range = document.createRange();
            range.setStart(node, i);
            range.setEnd(node, i + q.length);
            ranges.push(range);
            i = lower.indexOf(q, i + q.length);
        }
    }
    return ranges;
}

function paint(): void {
    if (typeof CSS === 'undefined' || !CSS.highlights) return;
    CSS.highlights.set(HL_ALL, new Highlight(...F.ranges));
    const cur = F.ranges[F.index];
    if (cur) CSS.highlights.set(HL_CURRENT, new Highlight(cur));
    else CSS.highlights.delete(HL_CURRENT);
}

function clearPaint(): void {
    if (typeof CSS === 'undefined' || !CSS.highlights) return;
    CSS.highlights.delete(HL_ALL);
    CSS.highlights.delete(HL_CURRENT);
}

/** Scroll the transcript so the current match is in view (centred). */
function reveal(): void {
    const range = F.ranges[F.index];
    const box = transcript();
    if (!range || !box) return;
    const r = range.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    if (r.top < b.top + 40 || r.bottom > b.bottom - 40) {
        box.scrollTop += r.top - b.top - b.height / 2;
    }
}

/** Search again (query changed, or the transcript did). */
function search(scroll: boolean): void {
    const q = F.query.trim().toLowerCase();
    const box = transcript();
    F.ranges = q && box ? collectRanges(box, q) : [];
    if (F.index >= F.ranges.length) F.index = 0;
    paint();
    updateCount();
    if (scroll) reveal();
}

function observe(): void {
    observer?.disconnect();
    const root = document.getElementById('root');
    if (!root) return;
    observer = new MutationObserver((records) => {
        // Our own highlights don't mutate the DOM; anything else does.
        if (!records.length) return;
        // Throttled, not debounced: while a reply streams the transcript
        // changes continuously, and the count / highlights must follow.
        if (researchTimer) return;
        researchTimer = setTimeout(() => {
            researchTimer = null;
            if (!F.open) return;
            if (!transcript()) {
                closeFind(false); // left the chat (e.g. Settings)
                return;
            }
            search(false);
        }, 250);
    });
    observer.observe(root, { childList: true, subtree: true, characterData: true });
}

export function openFind(): void {
    const c = currentChat();
    if (!transcript() || (c && c.draft)) return;
    if (!F.open) {
        // Start from the text selected in the transcript, if any.
        const sel = window.getSelection();
        const picked = sel && !sel.isCollapsed && transcript()?.contains(sel.anchorNode) ? sel.toString().trim() : '';
        if (picked && picked.length <= 80 && !picked.includes('\n')) {
            F.query = picked;
            F.index = 0;
        }
        F.open = true;
        render();
        observe();
        search(true);
    }
    const input = $<HTMLInputElement>('#sh-find-input');
    input?.focus();
    input?.select();
}

export function closeFind(refocus = true): void {
    if (!F.open) return;
    F.open = false;
    observer?.disconnect();
    observer = null;
    clearPaint();
    F.ranges = [];
    render();
    if (refocus) document.querySelector<HTMLTextAreaElement>('#root .prompt-area .field')?.focus();
}

/** The top bar's find button: open, or close when open. */
export function toggleFind(): void {
    if (F.open) closeFind();
    else openFind();
}

function step(d: number): void {
    if (!F.ranges.length) return;
    F.index = (F.index + d + F.ranges.length) % F.ranges.length;
    paint();
    updateCount();
    reveal();
}

INPUT.find = (el) => {
    F.query = (el as HTMLInputElement).value;
    F.index = 0;
    search(true);
};

KEYS.find = (_el, ev) => {
    if (ev.key === 'Enter') {
        ev.preventDefault();
        step(ev.shiftKey ? -1 : 1);
        return true;
    }
    if (ev.key === 'Escape') {
        ev.preventDefault();
        closeFind();
        return true;
    }
    return false;
};

ACT.findNext = () => step(1);
ACT.findPrev = () => step(-1);
ACT.findClose = () => closeFind();

window.addEventListener('resize', () => {
    if (F.open) place(bar());
});
