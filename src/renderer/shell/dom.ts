// ============================================================
// Shell — DOM & formatting helpers
// ============================================================

export const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document): T | null =>
    root.querySelector<T>(sel);

export const $$ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document): T[] =>
    Array.from(root.querySelectorAll<T>(sel));

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escape text for interpolation into HTML (content or attribute). */
export function esc(value: unknown): string {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Compact relative time for list rows: now · 5m · 3h · 2d · Dec 5 · Dec 2024. */
export function relTime(ts: number | undefined): string {
    if (typeof ts !== 'number' || !Number.isFinite(ts)) return '';
    const diff = Date.now() - ts;
    if (diff < MIN) return 'now';
    if (diff < HOUR) return `${Math.floor(diff / MIN)}m`;
    if (diff < DAY) return `${Math.floor(diff / HOUR)}h`;
    if (diff < 7 * DAY) return `${Math.floor(diff / DAY)}d`;
    const d = new Date(ts);
    const month = d.toLocaleString('en-US', { month: 'short' });
    return d.getFullYear() === new Date().getFullYear() ? `${month} ${d.getDate()}` : `${month} ${d.getFullYear()}`;
}

/** Longer relative time for prose: just now · 5 min ago · yesterday · Dec 5. */
export function agoText(ts: number | undefined): string {
    if (typeof ts !== 'number' || !Number.isFinite(ts)) return '';
    const diff = Date.now() - ts;
    if (diff < MIN) return 'just now';
    if (diff < HOUR) return `${Math.floor(diff / MIN)} min ago`;
    if (diff < DAY) {
        const h = Math.floor(diff / HOUR);
        return `${h} hour${h > 1 ? 's' : ''} ago`;
    }
    if (diff < 2 * DAY) return 'yesterday';
    if (diff < 7 * DAY) return `${Math.floor(diff / DAY)} days ago`;
    return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/** Two-letter avatar for a workspace name: "eca-desktop" → "ED". */
export function initials(name: string): string {
    const parts = name.split(/[-_ .]+/).filter(Boolean);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return name.slice(0, 2).toUpperCase();
}

export type Platform = 'mac' | 'win' | 'linux';

export function detectPlatform(nodePlatform: string | undefined): Platform {
    if (nodePlatform === 'darwin') return 'mac';
    if (nodePlatform === 'win32') return 'win';
    return 'linux';
}

let platform: Platform = 'linux';
export function setPlatform(p: Platform): void {
    platform = p;
}
export function getPlatform(): Platform {
    return platform;
}

/** "Mod+Shift+K" → "⌘⇧K" on macOS, "Ctrl+Shift+K" elsewhere. */
export function keyLabel(combo: string): string {
    const mac = platform === 'mac';
    const map: Record<string, string> = mac
        ? { Mod: '⌘', Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Enter: '↩', Backspace: '⌫', Up: '↑', Down: '↓', Left: '←', Right: '→', Tab: '⇥', Esc: 'Esc' }
        : { Mod: 'Ctrl', Ctrl: 'Ctrl', Alt: 'Alt', Shift: 'Shift', Enter: 'Enter', Backspace: 'Backspace', Up: '↑', Down: '↓', Left: '←', Right: '→', Tab: 'Tab', Esc: 'Esc' };
    const parts = combo.split('+').map((p) => map[p] ?? p);
    return mac ? parts.join('') : parts.join('+');
}

export function kbd(combo: string | undefined): string {
    return combo ? `<kbd class="sh-kbd">${esc(keyLabel(combo))}</kbd>` : '';
}

export function fileManagerName(): string {
    return platform === 'mac' ? 'Finder' : platform === 'win' ? 'Explorer' : 'Files';
}
