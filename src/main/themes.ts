// ============================================================
// User themes — JSON files in ~/.config/eca-desktop/themes (#24)
// ============================================================
//
// Each `*.json` file in the themes folder is a theme the Settings ›
// Appearance page (and the palette) can pick. A theme extends a built-in
// one (`base`: dark | light) and overrides colors and fonts:
//
//   {
//     "name": "Midnight",
//     "base": "dark",
//     "colors": { "accent": "#7c8cff", "background": "#0f1424", "foreground": "#d8def0" },
//     "fonts": { "ui": "Inter, sans-serif", "mono": "'JetBrains Mono', monospace" },
//     "variables": { "--eca-diff-insert-bg": "rgba(74, 222, 128, 0.2)" }
//   }
//
// Friendly color keys (COLOR_VARS) map onto both the shell's `--sh-*`
// variables and the chat webview's `--eca-*` ones; `variables` sets any
// `--sh-*` / `--eca-*` / `--d-*` variable directly. Values are validated
// (no `;`, braces, `url(` …): keys that can't be used are ignored (listed
// as warnings, the rest applies); a file with nothing usable is listed
// with its error. The folder is watched: saving a file re-applies it
// live. The renderer applies the selected theme's variables on <html>
// (theme-bootstrap.ts).

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export type ThemeBase = 'dark' | 'light';

export interface ThemePreview {
    background: string;
    sidebar: string;
    line: string;
    foreground: string;
    accent: string;
}

export interface UserTheme {
    /** `custom:<file name>` — what the `theme` preference stores. */
    id: string;
    name: string;
    base: ThemeBase;
    /** Absolute path of the JSON file. */
    file: string;
    /** CSS custom properties to set on <html>. */
    vars: Record<string, string>;
    /** Colors for the theme card. */
    preview: ThemePreview;
    /** Why the file couldn't be used (the theme is listed, not selectable). */
    error?: string;
    /** Keys that were ignored (the rest of the theme applies). */
    warnings?: string[];
}

/** Friendly color keys → the CSS variables they set. */
export const COLOR_VARS: Readonly<Record<string, readonly string[]>> = {
    accent: ['--sh-accent', '--eca-accent-fg', '--eca-link-fg', '--eca-toggle-bg', '--eca-button-primary-hover-bg'],
    background: ['--sh-bg', '--eca-editor-bg', '--eca-base-bg'],
    sidebar: ['--sh-bg-sidebar', '--eca-sidebar-bg'],
    panel: ['--sh-bg-panel', '--sh-bg-elev', '--eca-panel-bg'],
    panelAlt: ['--sh-bg-panel-2'],
    input: ['--sh-bg-input', '--eca-input-bg'],
    hover: ['--sh-bg-hover', '--eca-base-hover', '--eca-button-secondary-hover-bg'],
    selection: ['--sh-bg-active', '--eca-button-secondary-active-bg'],
    border: ['--sh-border', '--eca-base-border', '--eca-panel-border', '--eca-button-secondary-border'],
    borderStrong: ['--sh-border-strong'],
    foreground: ['--sh-fg', '--eca-editor-fg', '--eca-fg', '--eca-input-fg', '--eca-button-secondary-fg'],
    muted: ['--sh-fg-muted', '--eca-item-selectable-fg'],
    subtle: ['--sh-fg-subtle', '--eca-input-placeholder-fg'],
    code: ['--sh-code-bg'],
    tooltip: ['--sh-tooltip-bg', '--eca-tooltip-bg'],
    success: ['--sh-ok', '--eca-success-fg'],
    warning: ['--sh-warn', '--eca-warning-fg', '--eca-warning-message-fg'],
    approval: ['--sh-approval', '--eca-approval-fg'],
    error: ['--sh-danger', '--eca-error-fg'],
    info: ['--sh-info'],
    logo: ['--eca-logo-fg'],
};

/** Font keys → the CSS variables they set. */
export const FONT_VARS: Readonly<Record<string, readonly string[]>> = {
    ui: ['--sh-font-ui', '--eca-ui-font'],
    mono: ['--sh-font-mono', '--eca-monospace-font', '--eca-editor-font-family', '--eca-code-font'],
};

const BASE_PREVIEW: Record<ThemeBase, ThemePreview> = {
    dark: { background: '#0c0c0c', sidebar: '#080808', line: '#2a2a2a', foreground: '#e0e4ea', accent: '#00a5b8' },
    light: { background: '#ffffff', sidebar: '#f1f3f5', line: '#dde1e6', foreground: '#1f2328', accent: '#00a5b8' },
};

const MAX_THEMES = 50;
const MAX_FILE_BYTES = 64 * 1024;

const COLOR_RE = /^(#[0-9a-f]{3,8}|(rgba?|hsla?|oklch|oklab|lab|lch|color-mix)\([^;{}<>\\]{1,160}\)|[a-z]{3,30})$/i;
const FONT_RE = /^[\w\s,'"().-]{1,200}$/;
const VAR_NAME_RE = /^--(sh|eca|d)-[a-z0-9-]{1,60}$/;
// CSS functions that load something (images, worklets) or used to run
// script, and @import. The renderer sets values with
// `style.setProperty`, so nothing can end the declaration; this keeps a
// theme from fetching anything either (on top of the page's CSP).
const FETCHING_RE = /(?:url|src|image|image-set|cross-fade|element|paint|expression)\s*\(|@import/i;

export function isThemeColor(value: unknown): value is string {
    return typeof value === 'string'
        && COLOR_RE.test(value.trim())
        // Colors never need strings (an image-set("…") hiding in a list would).
        && !/["']/.test(value)
        && !FETCHING_RE.test(value);
}

/** A raw variable value: anything that can't end the declaration or fetch something. */
export function isSafeCssValue(value: unknown): value is string {
    return typeof value === 'string'
        && value.trim().length > 0
        && value.length <= 300
        && !/[;{}<>\\]/.test(value)
        && !FETCHING_RE.test(value);
}

/** The folder themes are read from (`$XDG_CONFIG_HOME` or `~/.config`). */
export function themesDir(): string {
    const configHome = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config');
    return path.join(configHome, 'eca-desktop', 'themes');
}

function slugOf(fileName: string): string {
    const slug = path.basename(fileName, path.extname(fileName))
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^[^a-z0-9]+/, '')
        .slice(0, 64);
    return slug || 'theme';
}

/**
 * Theme ids for the files of the folder, stable as files come and go: a
 * file whose name already is its slug (`midnight.json`) always gets it;
 * other clashing names (`Midnight.json`) get `-2`, `-3`… (kept within the
 * 64 characters a `custom:` id allows).
 */
function themeIds(files: string[]): Map<string, string> {
    const canonical = (f: string): boolean => slugOf(f) === path.basename(f, path.extname(f));
    const ordered = [...files].sort((a, b) =>
        Number(canonical(b)) - Number(canonical(a)) || (a < b ? -1 : a > b ? 1 : 0));
    const used = new Set<string>();
    const ids = new Map<string, string>();
    for (const f of ordered) {
        const base = slugOf(f);
        let slug = base;
        for (let n = 2; used.has(slug); n++) slug = `${base.slice(0, 58)}-${n}`;
        used.add(slug);
        ids.set(f, `custom:${slug}`);
    }
    return ids;
}

/** Parse one theme file's JSON into CSS variables. Throws a readable error. */
export function parseTheme(raw: string, file: string, id: string): UserTheme {
    let data: unknown;
    try {
        data = JSON.parse(raw);
    } catch (err) {
        throw new Error(`Invalid JSON: ${(err as Error).message}`);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('A theme must be a JSON object.');
    const t = data as Record<string, unknown>;
    const base: ThemeBase = t.base === 'light' ? 'light' : 'dark';
    if (t.base !== undefined && t.base !== 'dark' && t.base !== 'light') {
        throw new Error('"base" must be "dark" or "light".');
    }
    const name = typeof t.name === 'string' && t.name.trim() ? t.name.trim().slice(0, 60) : path.basename(file, '.json');
    const vars: Record<string, string> = {};
    const problems: string[] = [];

    const colors = t.colors;
    if (colors !== undefined) {
        if (!colors || typeof colors !== 'object' || Array.isArray(colors)) throw new Error('"colors" must be an object.');
        for (const [key, value] of Object.entries(colors as Record<string, unknown>)) {
            const targets = COLOR_VARS[key];
            if (!targets) {
                problems.push(`unknown color "${key}"`);
                continue;
            }
            if (!isThemeColor(value)) {
                problems.push(`invalid color for "${key}"`);
                continue;
            }
            for (const v of targets) vars[v] = value.trim();
            if (key === 'accent') {
                // Primary buttons sit a shade darker than the accent.
                vars['--eca-button-primary-bg'] = `color-mix(in srgb, ${value.trim()} 75%, black)`;
                vars['--eca-button-primary-active-bg'] = `color-mix(in srgb, ${value.trim()} 50%, black)`;
            }
        }
    }

    const fonts = t.fonts;
    if (fonts !== undefined) {
        if (!fonts || typeof fonts !== 'object' || Array.isArray(fonts)) throw new Error('"fonts" must be an object.');
        for (const [key, value] of Object.entries(fonts as Record<string, unknown>)) {
            const targets = FONT_VARS[key];
            if (!targets) {
                problems.push(`unknown font "${key}" (use "ui" or "mono")`);
                continue;
            }
            if (typeof value !== 'string' || !FONT_RE.test(value)) {
                problems.push(`invalid font for "${key}"`);
                continue;
            }
            for (const v of targets) vars[v] = value.trim();
        }
    }

    const variables = t.variables;
    if (variables !== undefined) {
        if (!variables || typeof variables !== 'object' || Array.isArray(variables)) throw new Error('"variables" must be an object.');
        for (const [key, value] of Object.entries(variables as Record<string, unknown>)) {
            if (!VAR_NAME_RE.test(key)) {
                problems.push(`"${key}" is not a --sh-*, --eca-* or --d-* variable`);
                continue;
            }
            if (!isSafeCssValue(value)) {
                problems.push(`invalid value for "${key}"`);
                continue;
            }
            vars[key] = value.trim();
        }
    }

    if (Object.keys(vars).length === 0) {
        throw new Error(problems.length ? `Nothing usable: ${problems.join(', ')}.` : 'No colors, fonts or variables set.');
    }
    const preview: ThemePreview = {
        background: vars['--sh-bg'] ?? BASE_PREVIEW[base].background,
        sidebar: vars['--sh-bg-sidebar'] ?? BASE_PREVIEW[base].sidebar,
        line: vars['--sh-border-strong'] ?? vars['--sh-border'] ?? BASE_PREVIEW[base].line,
        foreground: vars['--sh-fg'] ?? BASE_PREVIEW[base].foreground,
        accent: vars['--sh-accent'] ?? BASE_PREVIEW[base].accent,
    };
    return {
        id, name, base, file, vars, preview,
        ...(problems.length ? { warnings: problems } : {}),
    };
}

/** Read every theme of `dir` (sorted by name; broken files are listed with their error). */
export function loadThemes(dir: string): UserTheme[] {
    let files: string[];
    try {
        files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.json')).sort().slice(0, MAX_THEMES);
    } catch {
        return [];
    }
    const ids = themeIds(files);
    const themes: UserTheme[] = [];
    for (const f of files) {
        const file = path.join(dir, f);
        const id = ids.get(f)!;
        try {
            const stat = fs.statSync(file);
            if (!stat.isFile()) continue;
            if (stat.size > MAX_FILE_BYTES) throw new Error('File is larger than 64 KB.');
            themes.push(parseTheme(fs.readFileSync(file, 'utf-8'), file, id));
        } catch (err) {
            const base: ThemeBase = 'dark';
            themes.push({
                id,
                name: path.basename(f, '.json'),
                base,
                file,
                vars: {},
                preview: BASE_PREVIEW[base],
                error: (err as Error).message,
            });
        }
    }
    return themes.sort((a, b) => a.name.localeCompare(b.name));
}

/** Written when the themes folder is first opened, as a starting point. */
export const EXAMPLE_THEME = {
    name: 'Midnight',
    base: 'dark',
    colors: {
        accent: '#7c8cff',
        background: '#0f1424',
        sidebar: '#0b0f1c',
        panel: '#151b2e',
        panelAlt: '#1a2137',
        input: '#121829',
        hover: 'rgba(148, 163, 255, 0.07)',
        selection: 'rgba(148, 163, 255, 0.12)',
        border: '#222a42',
        borderStrong: '#2c3653',
        foreground: '#d8def0',
        muted: '#8b94b4',
        subtle: '#5d6688',
        code: '#0d1220',
    },
    fonts: {
        mono: "'JetBrains Mono', 'Fira Code', Menlo, Consolas, monospace",
    },
};

/** The deepest existing folder on the way to `dir` (`dir` itself when it exists). */
function nearestExisting(dir: string): string | null {
    for (let d = dir; ; d = path.dirname(d)) {
        try {
            if (fs.statSync(d).isDirectory()) return d;
        } catch { /* keep climbing */ }
        if (path.dirname(d) === d) return null;
    }
}

export type ThemeImportResult =
    | { ok: true; id: string; name: string; warnings?: string[] }
    | { ok: false; error: string };

/**
 * The themes of the themes folder, kept current: `onChange` fires
 * (debounced) whenever a file there is added, edited or removed — also
 * when the folder itself is created (e.g. `mkdir -p` while the app runs),
 * deleted or recreated, since until it exists its nearest existing parent
 * is watched instead.
 */
export class ThemeStore {
    private themes: UserTheme[] = [];
    private signature = '[]';
    private watcher: fs.FSWatcher | null = null;
    private watched: string | null = null;
    private timer: NodeJS.Timeout | null = null;

    constructor(
        private readonly onChange: (themes: UserTheme[]) => void = () => {},
        readonly dir: string = themesDir(),
    ) {
        this.themes = loadThemes(this.dir);
        this.signature = JSON.stringify(this.themes);
        this.watch();
    }

    list(): UserTheme[] {
        return this.themes;
    }

    find(id: string | undefined): UserTheme | undefined {
        return id ? this.themes.find((t) => t.id === id && !t.error) : undefined;
    }

    /** Read the folder again; `onChange` fires when the list changed. */
    reload(): UserTheme[] {
        const themes = loadThemes(this.dir);
        const signature = JSON.stringify(themes);
        this.themes = themes;
        if (signature !== this.signature) {
            this.signature = signature;
            this.onChange(themes);
        }
        return themes;
    }

    /** Re-check the folder (and what's watched) — a safety net for unreliable watching. */
    refresh(): UserTheme[] {
        this.watch();
        return this.reload();
    }

    /** Create the folder (with an example theme when empty) and start watching it. */
    ensureDir(): string {
        fs.mkdirSync(this.dir, { recursive: true });
        const hasJson = fs.readdirSync(this.dir).some((f) => f.toLowerCase().endsWith('.json'));
        if (!hasJson) {
            fs.writeFileSync(path.join(this.dir, 'midnight.json'), `${JSON.stringify(EXAMPLE_THEME, null, 2)}\n`, 'utf-8');
        }
        this.watch();
        this.reload();
        return this.dir;
    }

    /**
     * Copy a theme file into the folder. Refused (nothing copied) when it
     * can't be used at all; keys it had to ignore come back as warnings.
     */
    importFile(source: string): ThemeImportResult {
        let raw: string;
        try {
            if (fs.statSync(source).size > MAX_FILE_BYTES) return { ok: false, error: 'File is larger than 64 KB.' };
            raw = fs.readFileSync(source, 'utf-8');
        } catch (err) {
            return { ok: false, error: (err as Error).message };
        }
        try {
            parseTheme(raw, source, 'custom:import');
        } catch (err) {
            return { ok: false, error: (err as Error).message };
        }
        const base = slugOf(path.basename(source));
        let name = `${base}.json`;
        let target: string;
        try {
            fs.mkdirSync(this.dir, { recursive: true });
            for (let n = 2; fs.existsSync(path.join(this.dir, name)); n++) name = `${base.slice(0, 58)}-${n}.json`;
            target = path.join(this.dir, name);
            fs.writeFileSync(target, raw, 'utf-8');
        } catch (err) {
            return { ok: false, error: (err as Error).message };
        }
        this.watch();
        const added = this.reload().find((t) => t.file === target);
        if (!added) {
            // Past the number of themes listed: don't leave it behind.
            try { fs.rmSync(target, { force: true }); } catch { /* best effort */ }
            this.reload();
            return { ok: false, error: `The themes folder already has ${MAX_THEMES} themes.` };
        }
        if (added.error) return { ok: false, error: added.error };
        return { ok: true, id: added.id, name: added.name, ...(added.warnings ? { warnings: added.warnings } : {}) };
    }

    /** Watch the themes folder, or — while it doesn't exist — its nearest existing parent. */
    private watch(): void {
        const exists = fs.existsSync(this.dir);
        const target = exists ? this.dir : nearestExisting(path.dirname(this.dir));
        if (!target || (this.watcher && this.watched === target)) return;
        this.unwatch();
        // Watching a parent: only the next folder on the way matters.
        const next = exists ? null : path.relative(target, this.dir).split(path.sep)[0];
        try {
            this.watcher = fs.watch(target, (_event, file) => {
                if (next && file && file.toString() !== next) return;
                this.reloadSoon();
            });
            this.watched = target;
            this.watcher.on('error', () => this.unwatch());
        } catch {
            this.unwatch();
        }
    }

    private unwatch(): void {
        try { this.watcher?.close(); } catch { /* already closed */ }
        this.watcher = null;
        this.watched = null;
    }

    private reloadSoon(): void {
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            this.timer = null;
            // The folder may have appeared or gone: re-aim the watcher first.
            this.watch();
            this.reload();
        }, 200);
        this.timer.unref?.();
    }

    dispose(): void {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        this.unwatch();
    }
}
