/**
 * ECA Desktop — appearance bootstrap
 *
 * Imported by every renderer entry (shell, input dialog) so each window
 * applies the appearance preferences:
 *   - theme: `dark` | `light` | `system` (follows the OS) | `custom:<id>`,
 *     a user theme from ~/.config/eca-desktop/themes (CSS variables over a
 *     dark or light base, see main/themes.ts);
 *   - accent color, interface and code fonts, chat width, sidebar density.
 * `data-theme` on <html> picks theme.css's palette (dark / light); the
 * rest are CSS custom properties set inline on <html>, which win over the
 * stylesheet's, plus a density class.
 *
 * 1. First paint uses the last applied appearance, cached in localStorage
 *    (no flash of the default theme while the IPC round-trip runs).
 * 2. Then reconciles with the main process's preferences and themes.
 * 3. Live-updates on `preferences-updated`, `themes-updated` (a theme file
 *    was saved) and OS light/dark switches (for `system`).
 *
 * Idempotent: calling initThemeBootstrap() more than once is a no-op.
 *
 * This file intentionally does not extend the global Window interface —
 * each entry bundle declares its own `ecaDesktop` shape. We read through
 * a narrow local interface via a cast instead.
 */

export type ResolvedTheme = 'light' | 'dark';

export interface AppearancePrefs {
    theme?: string;
    accent?: string;
    uiFont?: string;
    codeFont?: string;
    chatWidth?: string;
    growChatText?: boolean;
    density?: string;
}

export interface ThemeDefinition {
    id: string;
    base: ResolvedTheme;
    vars: Record<string, string>;
    error?: string;
}

export interface Appearance {
    theme: ResolvedTheme;
    vars: Record<string, string>;
    compact: boolean;
    /** The chat text keeps its size on wide chats (`growChatText: false`). */
    fixedChatText: boolean;
}

interface ThemeBridge {
    getPreferences: () => Promise<AppearancePrefs | undefined>;
    onPreferencesUpdated: (cb: (prefs: AppearancePrefs) => void) => void;
    themes?: {
        list: () => Promise<{ themes?: ThemeDefinition[] } | undefined>;
        onUpdated: (cb: (data: { themes?: ThemeDefinition[] }) => void) => void;
    };
}

interface InitFlagHolder {
    __ecaThemeBootstrapInitialized?: boolean;
}

const CACHE_KEY = 'eca-desktop-appearance';
const LEGACY_THEME_CACHE_KEY = 'eca-desktop-theme-cache';

/** Variables a code font sets (shell + webview code blocks, diffs, config editor). */
const MONO_VARS = ['--sh-font-mono', '--eca-monospace-font', '--eca-editor-font-family', '--eca-code-font'];
const UI_FONT_VARS = ['--sh-font-ui', '--eca-ui-font'];
/**
 * Target width of the chat column (theme.css `--sh-chat-w`, which may use
 * container units of the chat area). `auto` (or unset) keeps the
 * stylesheet's fluid default: 80 % of the chat area, 52–100rem.
 */
const CHAT_WIDTHS: Record<string, string> = { comfortable: '52rem', wide: '64rem', full: '100cqi' };

const isHex = (v: unknown): v is string => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);

/** Pure: what the preferences + user themes resolve to. */
export function computeAppearance(
    prefs: AppearancePrefs,
    themes: ThemeDefinition[],
    systemPrefersLight: boolean,
): Appearance {
    const vars: Record<string, string> = {};
    let theme: ResolvedTheme = 'dark';
    const selected = prefs.theme ?? 'dark';
    if (selected === 'light' || selected === 'dark') {
        theme = selected;
    } else if (selected === 'system') {
        theme = systemPrefersLight ? 'light' : 'dark';
    } else {
        const custom = themes.find((t) => t.id === selected && !t.error);
        if (custom) {
            theme = custom.base === 'light' ? 'light' : 'dark';
            Object.assign(vars, custom.vars);
        }
    }
    if (isHex(prefs.accent)) {
        const a = prefs.accent;
        // Text-colored uses need more contrast on white.
        const text = theme === 'light' ? `color-mix(in srgb, ${a} 78%, black)` : a;
        Object.assign(vars, {
            '--sh-accent': a,
            '--eca-accent-fg': text,
            '--eca-link-fg': text,
            '--eca-toggle-bg': `color-mix(in srgb, ${a} 75%, black)`,
            '--eca-button-primary-bg': `color-mix(in srgb, ${a} 75%, black)`,
            '--eca-button-primary-hover-bg': a,
            '--eca-button-primary-active-bg': `color-mix(in srgb, ${a} 50%, black)`,
        });
        if (theme === 'light') vars['--eca-logo-fg'] = a;
    }
    if (prefs.uiFont) for (const v of UI_FONT_VARS) vars[v] = prefs.uiFont;
    if (prefs.codeFont) for (const v of MONO_VARS) vars[v] = prefs.codeFont;
    const width = prefs.chatWidth ? CHAT_WIDTHS[prefs.chatWidth] : undefined;
    if (width) vars['--sh-chat-w'] = width;
    return { theme, vars, compact: prefs.density === 'compact', fixedChatText: prefs.growChatText === false };
}

let appliedVars: string[] = [];

function applyAppearance(a: Appearance): void {
    const html = document.documentElement;
    // theme.css scopes its variables to html[data-editor="desktop"]. The
    // embedded eca-webview reads localStorage.editor ("desktop", set by
    // index-bootstrap.ts) and assigns the same attribute when it mounts;
    // seeding it here makes the shell render themed on first paint.
    if (html.getAttribute('data-editor') !== 'desktop') html.setAttribute('data-editor', 'desktop');
    html.setAttribute('data-theme', a.theme);
    // Only touch the variables we own (the webview sets --eca-font-size,
    // the shell its animation clocks).
    for (const name of appliedVars) {
        if (!(name in a.vars)) html.style.removeProperty(name);
    }
    for (const [name, value] of Object.entries(a.vars)) html.style.setProperty(name, value);
    appliedVars = Object.keys(a.vars);
    html.classList.toggle('sh-density-compact', a.compact);
    html.classList.toggle('sh-chat-text-fixed', a.fixedChatText);
    try {
        localStorage.setItem(CACHE_KEY, JSON.stringify(a));
        localStorage.setItem(LEGACY_THEME_CACHE_KEY, a.theme);
    } catch {
        // Accept a minor flash on next open if storage is unavailable.
    }
}

function readCache(): Appearance {
    try {
        const raw = localStorage.getItem(CACHE_KEY);
        if (raw) {
            const a = JSON.parse(raw) as Partial<Appearance>;
            if (a && (a.theme === 'light' || a.theme === 'dark')) {
                const vars: Record<string, string> = {};
                for (const [k, v] of Object.entries(a.vars ?? {})) {
                    if (k.startsWith('--') && typeof v === 'string') vars[k] = v;
                }
                return { theme: a.theme, vars, compact: a.compact === true, fixedChatText: a.fixedChatText === true };
            }
        }
        const legacy = localStorage.getItem(LEGACY_THEME_CACHE_KEY);
        return { theme: legacy === 'light' ? 'light' : 'dark', vars: {}, compact: false, fixedChatText: false };
    } catch {
        // Storage may be unavailable (private browsing, sandbox, etc.)
        return { theme: 'dark', vars: {}, compact: false, fixedChatText: false };
    }
}

export function initThemeBootstrap(): void {
    const holder = window as unknown as InitFlagHolder;
    if (holder.__ecaThemeBootstrapInitialized) return;
    holder.__ecaThemeBootstrapInitialized = true;

    // Synchronous first paint with the last-known appearance.
    applyAppearance(readCache());

    const api = (window as unknown as { ecaDesktop?: ThemeBridge }).ecaDesktop;
    if (!api || typeof api.getPreferences !== 'function') {
        // Preload bridge unavailable — keep the cached appearance and bail.
        return;
    }

    let prefs: AppearancePrefs | null = null;
    let themes: ThemeDefinition[] = [];
    let themesLoaded = !api.themes;
    const media = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: light)') : null;
    const reapply = (): void => {
        if (!prefs) return;
        // A user theme needs the theme list: keep the cached look until then.
        if (prefs.theme?.startsWith('custom:') && !themesLoaded) return;
        applyAppearance(computeAppearance(prefs, themes, !!media?.matches));
    };

    api.getPreferences()
        .then((p) => {
            prefs = p ?? {};
            reapply();
        })
        .catch((err) => {
            console.error('[ThemeBootstrap] Failed to load preferences:', err);
        });
    if (typeof api.onPreferencesUpdated === 'function') {
        api.onPreferencesUpdated((p) => {
            prefs = p ?? {};
            reapply();
        });
    }
    if (api.themes) {
        api.themes.list()
            .then((data) => {
                themes = data?.themes ?? [];
            })
            .catch(() => { /* no user themes */ })
            .finally(() => {
                themesLoaded = true;
                reapply();
            });
        api.themes.onUpdated((data) => {
            themes = data?.themes ?? [];
            themesLoaded = true;
            reapply();
        });
    }
    media?.addEventListener('change', reapply);
}
