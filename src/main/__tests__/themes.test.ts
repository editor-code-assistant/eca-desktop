import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EXAMPLE_THEME, ThemeStore, isSafeCssValue, isThemeColor, loadThemes, parseTheme } from '../themes';

describe('parseTheme', () => {
    const parse = (theme: unknown) => parseTheme(JSON.stringify(theme), '/t/midnight.json', 'custom:midnight');

    it('maps friendly colors onto the shell and webview variables', () => {
        const t = parse({ name: 'Midnight', base: 'dark', colors: { background: '#0f1424', foreground: '#d8def0', accent: '#7c8cff' } });
        expect(t).toMatchObject({ id: 'custom:midnight', name: 'Midnight', base: 'dark' });
        expect(t.vars).toMatchObject({
            '--sh-bg': '#0f1424',
            '--eca-editor-bg': '#0f1424',
            '--sh-fg': '#d8def0',
            '--eca-editor-fg': '#d8def0',
            '--sh-accent': '#7c8cff',
            '--eca-link-fg': '#7c8cff',
            '--eca-button-primary-bg': 'color-mix(in srgb, #7c8cff 75%, black)',
        });
        expect(t.preview).toMatchObject({ background: '#0f1424', foreground: '#d8def0', accent: '#7c8cff' });
        expect(t.error).toBeUndefined();
    });

    it('sets fonts and raw variables, and previews the base theme for the rest', () => {
        const t = parse({
            base: 'light',
            fonts: { ui: 'Inter, sans-serif', mono: "'Fira Code', monospace" },
            variables: { '--eca-diff-insert-bg': 'rgba(74, 222, 128, 0.2)' },
        });
        expect(t.base).toBe('light');
        expect(t.name).toBe('midnight'); // the file name when "name" is missing
        expect(t.vars).toMatchObject({
            '--sh-font-ui': 'Inter, sans-serif',
            '--eca-ui-font': 'Inter, sans-serif',
            '--sh-font-mono': "'Fira Code', monospace",
            '--eca-monospace-font': "'Fira Code', monospace",
            '--eca-diff-insert-bg': 'rgba(74, 222, 128, 0.2)',
        });
        expect(t.preview.background).toBe('#ffffff');
    });

    it('ignores what it cannot use, says so, and keeps the rest usable', () => {
        const t = parse({
            colors: { background: '#000', glitter: '#fff', foreground: 'url(https://evil.example/x.png)' },
            variables: { color: 'red', '--other-thing': 'x', '--sh-bg-panel': 'red; display: none' },
        });
        expect(t.vars).toEqual({ '--sh-bg': '#000', '--eca-editor-bg': '#000', '--eca-base-bg': '#000' });
        expect(t.error).toBeUndefined();
        expect(t.warnings).toEqual([
            'unknown color "glitter"',
            'invalid color for "foreground"',
            '"color" is not a --sh-*, --eca-* or --d-* variable',
            '"--other-thing" is not a --sh-*, --eca-* or --d-* variable',
            'invalid value for "--sh-bg-panel"',
        ]);
    });

    it('rejects files without anything usable', () => {
        expect(() => parseTheme('{ nope', 'x.json', 'custom:x')).toThrow(/Invalid JSON/);
        expect(() => parse([])).toThrow(/JSON object/);
        expect(() => parse({ base: 'sepia', colors: { background: '#000' } })).toThrow(/"base" must be/);
        expect(() => parse({ name: 'Empty' })).toThrow(/No colors, fonts or variables/);
        expect(() => parse({ colors: { background: 'javascript' } })).not.toThrow(); // a (bogus) named color: harmless
    });

    it('validates colors and raw values', () => {
        for (const ok of ['#fff', '#0f1424', '#0f142480', 'rgb(1, 2, 3)', 'hsla(200 50% 40% / 0.5)', 'transparent', 'color-mix(in srgb, #fff 50%, black)']) {
            expect(isThemeColor(ok), ok).toBe(true);
        }
        for (const bad of [
            '#fff;', 'url(x)', 'rgb(1,2,3);color:red', 'expression(alert(1))', '', 42,
            // Image loads hiding behind a color function.
            'rgb(1,2,3), image-set("https://evil.example/x.png" 1x)',
            'color-mix(in srgb, src("https://x") 50%, red)',
        ]) {
            expect(isThemeColor(bad), String(bad)).toBe(false);
        }
        expect(isSafeCssValue('0 2px 8px rgba(0,0,0,.3)')).toBe(true);
        expect(isSafeCssValue("'JetBrains Mono', monospace")).toBe(true);
        for (const bad of [
            'x} body { color: red', '@import "x"', 'image-set("https://x" 1x)', '-webkit-image-set("https://x" 1x)',
            'src("https://x")', 'cross-fade(red, blue)', 'paint(worklet)', 'image("https://x")',
        ]) {
            expect(isSafeCssValue(bad), bad).toBe(false);
        }
    });
});

describe('loadThemes / ThemeStore', () => {
    let dir: string;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eca-themes-'));
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const write = (name: string, content: unknown) =>
        fs.writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));

    it('lists every JSON theme by name, with broken ones flagged', () => {
        write('Zen Garden.json', { name: 'Zen', colors: { accent: '#22c55e' } });
        write('aurora.json', { name: 'Aurora', base: 'light', colors: { background: '#fdfdff' } });
        write('broken.json', '{ "name": ');
        write('notes.txt', 'not a theme');

        const themes = loadThemes(dir);
        expect(themes.map((t) => [t.id, t.name])).toEqual([
            ['custom:aurora', 'Aurora'],
            ['custom:broken', 'broken'],
            ['custom:zen-garden', 'Zen'],
        ]);
        expect(themes[1].error).toMatch(/Invalid JSON/);
        expect(themes[0].base).toBe('light');
    });

    it('returns nothing for a missing folder', () => {
        expect(loadThemes(path.join(dir, 'nope'))).toEqual([]);
    });

    it('keeps ids stable and valid: a file named like its id keeps it, long names fit', () => {
        // Both slug to "mid-night" (names that differ only by case would be
        // one file on case-insensitive disks — macOS, Windows). "Mid Night"
        // sorts first, yet "mid-night.json", named like the id, gets it.
        write('Mid Night.json', { name: 'Spaced', colors: { accent: '#111111' } });
        write('mid-night.json', { name: 'Dashed', colors: { accent: '#222222' } });
        const long = `${'a'.repeat(70)}.json`;
        write(long, { colors: { accent: '#333333' } });
        write(`${'a'.repeat(64)}-x.json`, { colors: { accent: '#444444' } });

        const byName = Object.fromEntries(loadThemes(dir).map((t) => [t.name, t.id]));
        expect(byName.Dashed).toBe('custom:mid-night');
        expect(byName.Spaced).toBe('custom:mid-night-2');
        for (const id of Object.values(byName)) {
            expect(id, id).toMatch(/^custom:[a-z0-9][a-z0-9._-]{0,63}$/);
        }
        expect(new Set(Object.values(byName)).size).toBe(4);
    });

    it('lets a theme with ignored keys be picked', () => {
        write('partial.json', { colors: { background: '#101010', colour: '#fff' } });
        const store = new ThemeStore(() => {}, dir);
        expect(store.find('custom:partial')?.warnings).toEqual(['unknown color "colour"']);
        store.dispose();
    });

    it('notices a themes folder created after start (refresh, and the parent watcher)', async () => {
        const themesDir = path.join(dir, 'eca-desktop', 'themes');
        const changes: string[][] = [];
        const store = new ThemeStore((t) => changes.push(t.map((x) => x.id)), themesDir);
        expect(store.list()).toEqual([]);

        fs.mkdirSync(themesDir, { recursive: true });
        fs.writeFileSync(path.join(themesDir, 'dusk.json'), JSON.stringify({ colors: { accent: '#ff8800' } }));

        // The watcher on the nearest existing parent picks it up…
        await vi.waitFor(() => expect(changes.at(-1)).toEqual(['custom:dusk']), { timeout: 5000, interval: 50 });
        // …and the folder itself is watched from then on.
        fs.writeFileSync(path.join(themesDir, 'dawn.json'), JSON.stringify({ colors: { accent: '#ffcc00' } }));
        await vi.waitFor(() => expect(changes.at(-1)).toEqual(['custom:dawn', 'custom:dusk']), { timeout: 5000, interval: 50 });
        // refresh() re-reads on demand and only reports real changes.
        const before = changes.length;
        expect(store.refresh().map((t) => t.id)).toEqual(['custom:dawn', 'custom:dusk']);
        expect(changes.length).toBe(before);
        store.dispose();
    });

    it('creates the folder with an example theme, and finds only usable themes', () => {
        const themesDir = path.join(dir, 'eca-desktop', 'themes');
        const changes: number[] = [];
        const store = new ThemeStore((t) => changes.push(t.length), themesDir);
        expect(store.list()).toEqual([]);

        store.ensureDir();
        const example = JSON.parse(fs.readFileSync(path.join(themesDir, 'midnight.json'), 'utf-8'));
        expect(example).toEqual(EXAMPLE_THEME);
        expect(store.list().map((t) => t.id)).toEqual(['custom:midnight']);
        expect(store.find('custom:midnight')?.name).toBe('Midnight');
        expect(store.find('custom:nope')).toBeUndefined();
        expect(changes.at(-1)).toBe(1);

        // An existing theme is never overwritten.
        fs.writeFileSync(path.join(themesDir, 'midnight.json'), JSON.stringify({ name: 'Mine', colors: { background: '#111' } }));
        store.ensureDir();
        expect(store.find('custom:midnight')?.name).toBe('Mine');
        store.dispose();
    });

    it('imports a valid theme under a free name and refuses broken ones', () => {
        const themesDir = path.join(dir, 'themes');
        const store = new ThemeStore(() => {}, themesDir);
        const src = path.join(dir, 'Solar Flare.json');
        fs.writeFileSync(src, JSON.stringify({ name: 'Solar Flare', colors: { accent: '#f59e0b' } }));

        expect(store.importFile(src)).toEqual({ ok: true, id: 'custom:solar-flare', name: 'Solar Flare' });
        expect(store.importFile(src)).toEqual({ ok: true, id: 'custom:solar-flare-2', name: 'Solar Flare' });

        const bad = path.join(dir, 'bad.json');
        fs.writeFileSync(bad, JSON.stringify({ name: 'Bad' }));
        expect(store.importFile(bad)).toMatchObject({ ok: false, error: expect.stringMatching(/No colors/) });
        expect(fs.existsSync(path.join(themesDir, 'bad.json'))).toBe(false);
        store.dispose();
    });

    it('imports a partly valid theme, reporting what it ignored', () => {
        const themesDir = path.join(dir, 'themes');
        const store = new ThemeStore(() => {}, themesDir);
        const src = path.join(dir, 'half.json');
        fs.writeFileSync(src, JSON.stringify({ name: 'Half', colors: { accent: '#f59e0b', sparkle: '#fff' } }));

        expect(store.importFile(src)).toEqual({
            ok: true, id: 'custom:half', name: 'Half', warnings: ['unknown color "sparkle"'],
        });
        expect(store.find('custom:half')).toBeDefined();
        store.dispose();
    });
});
