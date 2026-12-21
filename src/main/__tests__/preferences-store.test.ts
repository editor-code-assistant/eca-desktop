import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type * as ConstantsModule from '../constants';

// Mock electron (transitive import chain compatibility).
vi.mock('electron', () => ({
    BrowserWindow: vi.fn(),
}));

// Redirect getDataDir to a temp directory per test so we never touch
// the real ~/.eca-desktop/ folder.
let tmpDir: string;
vi.mock('../constants', async () => {
    const actual = await vi.importActual<typeof ConstantsModule>('../constants');
    return {
        ...actual,
        getDataDir: () => tmpDir,
    };
});

import {
    PreferencesStore,
    autoSleepMinutes,
    maxAwakeWorkspaces,
    DEFAULT_AUTO_SLEEP_MINUTES,
    DEFAULT_MAX_AWAKE_WORKSPACES,
} from '../preferences-store';

describe('PreferencesStore', () => {
    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eca-prefs-test-'));
    });

    afterEach(() => {
        try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
            // ignore
        }
    });

    it('returns defaults when no file exists', () => {
        const store = new PreferencesStore();
        expect(store.get()).toEqual({ schemaVersion: 1 });
    });

    it('persists and reloads serverBinaryPath', () => {
        const store = new PreferencesStore();
        store.set({ serverBinaryPath: '/usr/local/bin/eca' });

        const fresh = new PreferencesStore();
        expect(fresh.get()).toEqual({
            schemaVersion: 1,
            serverBinaryPath: '/usr/local/bin/eca',
        });
    });

    it('normalizes empty string to unset', () => {
        const store = new PreferencesStore();
        store.set({ serverBinaryPath: '/tmp/eca' });
        store.set({ serverBinaryPath: '' });
        expect(store.get()).toEqual({ schemaVersion: 1 });
    });

    it('trims whitespace from serverBinaryPath', () => {
        const store = new PreferencesStore();
        store.set({ serverBinaryPath: '  /usr/local/bin/eca  ' });
        expect(store.get().serverBinaryPath).toBe('/usr/local/bin/eca');
    });

    it('clearServerBinaryPath removes the field', () => {
        const store = new PreferencesStore();
        store.set({ serverBinaryPath: '/tmp/eca' });
        store.clearServerBinaryPath();
        expect(store.get()).toEqual({ schemaVersion: 1 });
    });

    it('keeps sendProcessId only as a boolean (unset: the process ID is sent)', () => {
        const store = new PreferencesStore();
        expect(store.get().sendProcessId).toBeUndefined();
        expect(store.set({ sendProcessId: false }).sendProcessId).toBe(false);
        expect(new PreferencesStore().get().sendProcessId).toBe(false);
        expect(store.set({ sendProcessId: 'no' as never }).sendProcessId).toBeUndefined();
    });

    it('forces schemaVersion to 1 on set', () => {
        const store = new PreferencesStore();
        // @ts-expect-error — testing tolerance to a stray field
        store.set({ schemaVersion: 99, serverBinaryPath: '/x' });
        expect(store.get().schemaVersion).toBe(1);
    });

    it('get() returns a defensive copy', () => {
        const store = new PreferencesStore();
        store.set({ serverBinaryPath: '/tmp/eca' });
        const snapshot = store.get();
        snapshot.serverBinaryPath = '/mutated';
        expect(store.get().serverBinaryPath).toBe('/tmp/eca');
    });

    it('ignores a corrupt file and keeps defaults (the file is kept aside)', () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        fs.writeFileSync(path.join(tmpDir, 'preferences.json'), 'not json', 'utf-8');
        const store = new PreferencesStore();
        expect(store.get()).toEqual({ schemaVersion: 1 });
        expect(fs.readdirSync(tmpDir).some((f) => f.startsWith('preferences.json.corrupt-'))).toBe(true);
        error.mockRestore();
    });

    it('validates what it reads from disk like what it is given', () => {
        fs.writeFileSync(path.join(tmpDir, 'preferences.json'), JSON.stringify({
            schemaVersion: 1,
            serverBinaryPath: 42,
            autoSleepMinutes: -1,
            maxAwakeWorkspaces: 99,
            accent: 'red',
            theme: 'neon',
            notifyFinished: 'yes',
            density: 'compact',
            futureSetting: { kept: true },
        }), 'utf-8');

        expect(new PreferencesStore().get()).toEqual({
            schemaVersion: 1,
            autoSleepMinutes: 0,
            maxAwakeWorkspaces: 20,
            density: 'compact',
            futureSetting: { kept: true },
        });
    });

    describe('workspace preferences', () => {
        it('defaults auto-sleep to 30 minutes and at most 3 awake workspaces', () => {
            const prefs = new PreferencesStore().get();
            expect(autoSleepMinutes(prefs)).toBe(DEFAULT_AUTO_SLEEP_MINUTES);
            expect(DEFAULT_AUTO_SLEEP_MINUTES).toBe(30);
            expect(maxAwakeWorkspaces(prefs)).toBe(DEFAULT_MAX_AWAKE_WORKSPACES);
            expect(DEFAULT_MAX_AWAKE_WORKSPACES).toBe(3);
        });

        it('persists valid values (0 = never / unlimited)', () => {
            const store = new PreferencesStore();
            store.set({ autoSleepMinutes: 0, maxAwakeWorkspaces: 0, startupRestore: 'restore-new', deleteMode: 'confirm' });
            const fresh = new PreferencesStore().get();
            expect(autoSleepMinutes(fresh)).toBe(0);
            expect(maxAwakeWorkspaces(fresh)).toBe(0);
            expect(fresh.startupRestore).toBe('restore-new');
            expect(fresh.deleteMode).toBe('confirm');
        });

        it('floors and clamps numbers, drops non-numbers', () => {
            const store = new PreferencesStore();
            expect(store.set({ autoSleepMinutes: 15.7, maxAwakeWorkspaces: 99 })).toMatchObject({
                autoSleepMinutes: 15,
                maxAwakeWorkspaces: 20,
            });
            expect(store.set({ autoSleepMinutes: -5 }).autoSleepMinutes).toBe(0);
            // @ts-expect-error — testing tolerance to a wrong type
            const next = store.set({ autoSleepMinutes: 'soon' });
            expect(next).not.toHaveProperty('autoSleepMinutes');
        });

        it('drops unknown enum values', () => {
            const store = new PreferencesStore();
            // @ts-expect-error — testing tolerance to bad values
            const next = store.set({ startupRestore: 'everything', deleteMode: 'never', workspaceSort: 'size', hideSleepingWorkspaces: 'yes' });
            expect(next).toEqual({ schemaVersion: 1 });
        });

        it('keeps how files open (a known way, a trimmed custom command) and the motion setting', () => {
            const store = new PreferencesStore();
            expect(store.set({ openFilesWith: 'zed' }).openFilesWith).toBe('zed');
            expect(store.set({ openFilesWith: 'notepad' as never }).openFilesWith).toBeUndefined();
            expect(store.set({ openFilesCommand: '  subl {file}:{line} ' }).openFilesCommand).toBe('subl {file}:{line}');
            expect(store.set({ openFilesCommand: '   ' }).openFilesCommand).toBeUndefined();
            expect(store.set({ motion: 'reduce' }).motion).toBe('reduce');
            expect(store.set({ motion: 'slow' as never }).motion).toBeUndefined();
        });

        it('keeps what Enter does while ECA works, steer or queue', () => {
            const store = new PreferencesStore();
            expect(store.set({ enterWhileWorking: 'queue' }).enterWhileWorking).toBe('queue');
            expect(store.set({ enterWhileWorking: 'steer' }).enterWhileWorking).toBe('steer');
            expect(store.set({ enterWhileWorking: 'send' as never }).enterWhileWorking).toBeUndefined();
        });

        it('keeps onboardingCompleted only as a boolean', () => {
            const store = new PreferencesStore();
            expect(store.set({ onboardingCompleted: true }).onboardingCompleted).toBe(true);
            expect(new PreferencesStore().get().onboardingCompleted).toBe(true);
            // @ts-expect-error — testing tolerance to bad values
            const next = store.set({ onboardingCompleted: 'yes' });
            expect(next.onboardingCompleted).toBeUndefined();
        });
    });

    describe('appearance preferences', () => {
        it('accepts the built-in themes, system and user themes', () => {
            const store = new PreferencesStore();
            for (const theme of ['dark', 'light', 'system', 'custom:midnight', 'custom:my-theme.v2'] as const) {
                expect(store.set({ theme }).theme).toBe(theme);
            }
            expect(store.set({ theme: 'custom:' as never }).theme).toBeUndefined();
            expect(store.set({ theme: 'custom:../../etc' as never }).theme).toBeUndefined();
            expect(store.set({ theme: 'solarized' as never }).theme).toBeUndefined();
        });

        it('keeps a #rrggbb accent (lower-cased); anything else means the theme default', () => {
            const store = new PreferencesStore();
            expect(store.set({ accent: '#7C8CFF' }).accent).toBe('#7c8cff');
            expect(store.set({ accent: '' }).accent).toBeUndefined();
            expect(store.set({ accent: 'red' }).accent).toBeUndefined();
            expect(store.set({ accent: '#fff;background:url(x)' }).accent).toBeUndefined();
        });

        it('keeps plain font-family lists only', () => {
            const store = new PreferencesStore();
            expect(store.set({ codeFont: "'JetBrains Mono', monospace" }).codeFont).toBe("'JetBrains Mono', monospace");
            expect(store.set({ uiFont: 'Inter, system-ui, sans-serif' }).uiFont).toBe('Inter, system-ui, sans-serif');
            expect(store.set({ codeFont: '' }).codeFont).toBeUndefined();
            expect(store.set({ uiFont: 'x; color: red' }).uiFont).toBeUndefined();
            expect(store.set({ uiFont: 'a'.repeat(201) }).uiFont).toBeUndefined();
        });

        it('drops unknown chat widths and densities', () => {
            const store = new PreferencesStore();
            expect(store.set({ chatWidth: 'wide', density: 'compact' })).toMatchObject({ chatWidth: 'wide', density: 'compact' });
            expect(store.set({ chatWidth: 'auto' }).chatWidth).toBe('auto');
            const next = store.set({ chatWidth: 'huge' as never, density: 'airy' as never });
            expect(next.chatWidth).toBeUndefined();
            expect(next.density).toBeUndefined();
        });

        it('keeps the side panel mode, a clamped panel width and the text-growth switch', () => {
            const store = new PreferencesStore();
            expect(store.set({ sidePanel: 'closed', sidePanelWidth: 512.7, growChatText: false }))
                .toMatchObject({ sidePanel: 'closed', sidePanelWidth: 512, growChatText: false });
            expect(store.set({ sidePanelWidth: 10 }).sidePanelWidth).toBe(280);
            expect(store.set({ sidePanelWidth: 99999 }).sidePanelWidth).toBe(4000);
            const next = store.set({ sidePanel: 'floating' as never, sidePanelWidth: 'wide' as never, growChatText: 'yes' as never });
            expect(next.sidePanel).toBeUndefined();
            expect(next.sidePanelWidth).toBeUndefined();
            expect(next.growChatText).toBeUndefined();
        });

        it('keeps notification switches only as booleans', () => {
            const store = new PreferencesStore();
            expect(store.set({ notifyFinished: false, notifyApproval: true, systemNotifications: false }))
                .toMatchObject({ notifyFinished: false, notifyApproval: true, systemNotifications: false });
            const next = store.set({ notifyFinished: 'no' as never, systemNotifications: 1 as never });
            expect(next.notifyFinished).toBeUndefined();
            expect(next.systemNotifications).toBeUndefined();
            expect(next.notifyApproval).toBe(true);
        });
    });
});
