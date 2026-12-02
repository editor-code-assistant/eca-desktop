// ============================================================
// Shell — F6 / Shift+F6: move between the window's areas
// ============================================================
//
// The sidebar, the chat's messages, the composer and the side panel, in
// that order (those on screen), as in browsers and editors. Each area
// takes focus where it makes sense: the open chat's row, the messages
// (then ↑/↓ walk them, see the webview), the prompt, the side panel's
// current tab.

import { $ } from './dom';
import { GLOBAL_KEYS } from './ui';

interface Area {
    root: () => HTMLElement | null;
    /** What gets the focus in it (else the area itself). */
    target: (root: HTMLElement) => HTMLElement | null;
}

const AREAS: Area[] = [
    {
        root: () => $('#sidebar'),
        target: (root) => $('.chat-row[aria-current="true"]', root) ?? $('.ws-row', root) ?? $('button', root),
    },
    {
        root: () => $('#root .messages-container'),
        target: () => null,
    },
    {
        root: () => $('#root .prompt-area'),
        target: (root) => $('textarea.field', root),
    },
    {
        root: () => $('#root .d-side-panel'),
        target: (root) => $('.d-sp-tab.on', root) ?? $('button', root),
    },
];

function shown(el: HTMLElement | null): el is HTMLElement {
    return !!el && el.offsetParent !== null;
}

GLOBAL_KEYS.push((ev) => {
    if (ev.key !== 'F6' || ev.ctrlKey || ev.altKey || ev.metaKey) return false;
    // A dialog keeps the focus.
    if ($('#sh-overlays')?.children.length) return false;
    const present = AREAS.map((area) => ({ area, root: area.root() })).filter((a) => shown(a.root));
    if (!present.length) return false;
    ev.preventDefault();
    const active = document.activeElement;
    const at = present.findIndex((a) => a.root!.contains(active));
    const step = ev.shiftKey ? -1 : 1;
    const next = at < 0 ? (ev.shiftKey ? present.length - 1 : 0) : (at + step + present.length) % present.length;
    const { area, root } = present[next];
    const target = area.target(root!) ?? root!;
    if (target.tabIndex < 0 && !target.hasAttribute('tabindex')) target.tabIndex = -1;
    target.focus();
    return true;
});
