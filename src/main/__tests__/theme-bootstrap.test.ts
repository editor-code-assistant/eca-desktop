import { describe, it, expect } from 'vitest';
// The renderer's appearance resolution is pure: tested here with the rest
// (src/renderer/** ships as-is in the app).
import type { ThemeDefinition } from '../../renderer/theme-bootstrap';
import { computeAppearance } from '../../renderer/theme-bootstrap';

const midnight: ThemeDefinition = {
    id: 'custom:midnight',
    base: 'dark',
    vars: { '--sh-bg': '#0f1424', '--sh-accent': '#7c8cff' },
};
const brokenLight: ThemeDefinition = { id: 'custom:paper', base: 'light', vars: {}, error: 'Invalid JSON' };

describe('computeAppearance', () => {
    it('defaults to the dark theme with no overrides', () => {
        expect(computeAppearance({}, [], true)).toEqual({ theme: 'dark', vars: {}, compact: false });
    });

    it('follows the OS for "system"', () => {
        expect(computeAppearance({ theme: 'system' }, [], true).theme).toBe('light');
        expect(computeAppearance({ theme: 'system' }, [], false).theme).toBe('dark');
    });

    it('applies a user theme over its base, and falls back to dark when it is missing or broken', () => {
        expect(computeAppearance({ theme: 'custom:midnight' }, [midnight], false))
            .toEqual({ theme: 'dark', vars: midnight.vars, compact: false });
        expect(computeAppearance({ theme: 'custom:gone' }, [midnight], false)).toEqual({ theme: 'dark', vars: {}, compact: false });
        expect(computeAppearance({ theme: 'custom:paper' }, [brokenLight], false).theme).toBe('dark');
    });

    it('lets the accent win over the theme, darkened for text on light', () => {
        const dark = computeAppearance({ theme: 'custom:midnight', accent: '#ec4899' }, [midnight], false);
        expect(dark.vars).toMatchObject({ '--sh-bg': '#0f1424', '--sh-accent': '#ec4899', '--eca-link-fg': '#ec4899' });
        const light = computeAppearance({ theme: 'light', accent: '#ec4899' }, [], false);
        expect(light.vars['--eca-link-fg']).toBe('color-mix(in srgb, #ec4899 78%, black)');
        expect(light.vars['--eca-logo-fg']).toBe('#ec4899');
        expect(computeAppearance({ accent: 'pink' }, [], false).vars).toEqual({});
    });

    it('sets fonts, chat width and density', () => {
        const a = computeAppearance(
            { uiFont: 'Inter, sans-serif', codeFont: "'Fira Code', monospace", chatWidth: 'full', density: 'compact' },
            [],
            false,
        );
        expect(a.vars).toMatchObject({
            '--sh-font-ui': 'Inter, sans-serif',
            '--eca-ui-font': 'Inter, sans-serif',
            '--sh-font-mono': "'Fira Code', monospace",
            '--eca-monospace-font': "'Fira Code', monospace",
            '--sh-chat-w': 'none',
        });
        expect(a.compact).toBe(true);
        expect(computeAppearance({ chatWidth: 'wide' }, [], false).vars['--sh-chat-w']).toBe('64em');
        expect(computeAppearance({ chatWidth: 'comfortable' }, [], false).vars['--sh-chat-w']).toBeUndefined();
    });
});
