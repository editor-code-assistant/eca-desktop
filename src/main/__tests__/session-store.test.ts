import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import type * as ConstantsModule from '../constants';

// Redirect getDataDir to a temp directory per test so we never touch
// the real ~/.eca-desktop/ folder.
let tmpDir: string;
vi.mock('../constants', async () => {
    const actual = await vi.importActual<typeof ConstantsModule>('../constants');
    return { ...actual, getDataDir: () => tmpDir };
});

import { SessionStore, sameWorkspaceUri, workspaceDisplayPath } from '../session-store';

describe('SessionStore', () => {
    const file = (): string => path.join(tmpDir, 'sessions.json');
    const a = { uri: 'file:///work/a', name: 'a' };
    const b = { uri: 'file:///work/b', name: 'b' };
    const c = { uri: 'file:///work/c', name: 'c' };

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eca-sessions-test-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('starts empty without a file', () => {
        const store = new SessionStore();
        expect(store.getWorkspaces()).toEqual([]);
        expect(store.getRecents()).toEqual([]);
        expect(store.getLastActiveUri()).toBeNull();
    });

    it('loads a v1 file (recents only) with an empty sidebar', () => {
        fs.writeFileSync(file(), JSON.stringify({
            recentWorkspaces: [{ uri: a.uri, name: 'a', lastOpened: 5 }],
        }));
        const store = new SessionStore();
        expect(store.getRecents()).toEqual([{ uri: a.uri, name: 'a', lastOpened: 5 }]);
        expect(store.getWorkspaces()).toEqual([]);
    });

    it('persists sidebar workspaces, order and the active one', () => {
        const store = new SessionStore();
        store.addWorkspace(a);
        store.addWorkspace(b);
        store.addWorkspace(a); // duplicate: no-op
        store.updateWorkspace(b.uri, { expanded: false, lastChatId: 'chat-9' });
        store.setLastActiveUri(b.uri);

        const fresh = new SessionStore();
        expect(fresh.getWorkspaces().map((w) => w.uri)).toEqual([a.uri, b.uri]);
        expect(fresh.getWorkspace(b.uri)).toMatchObject({ expanded: false, lastChatId: 'chat-9' });
        expect(fresh.getLastActiveUri()).toBe(b.uri);
        expect(JSON.parse(fs.readFileSync(file(), 'utf-8')).schemaVersion).toBe(2);
    });

    it('ignores malformed entries, duplicates and an unknown active uri', () => {
        fs.writeFileSync(file(), JSON.stringify({
            workspaces: [a, { name: 'no uri' }, a, { ...b, expanded: false }],
            lastActiveUri: 'file:///not/there',
        }));
        const store = new SessionStore();
        expect(store.getWorkspaces()).toEqual([
            { uri: a.uri, name: 'a', expanded: true },
            { uri: b.uri, name: 'b', expanded: false },
        ]);
        expect(store.getLastActiveUri()).toBeNull();
    });

    it('moves workspaces (clamped)', () => {
        const store = new SessionStore();
        [a, b, c].forEach((w) => store.addWorkspace(w));
        store.moveWorkspace(c.uri, 0);
        expect(store.getWorkspaces().map((w) => w.name)).toEqual(['c', 'a', 'b']);
        store.moveWorkspace(c.uri, 99);
        expect(store.getWorkspaces().map((w) => w.name)).toEqual(['a', 'b', 'c']);
    });

    it('removing the active workspace clears the active uri', () => {
        const store = new SessionStore();
        store.addWorkspace(a);
        store.setLastActiveUri(a.uri);
        store.removeWorkspace(a.uri);
        expect(store.getWorkspaces()).toEqual([]);
        expect(store.getLastActiveUri()).toBeNull();
    });

    it('updateWorkspaces applies several patches in one write and drops undefined fields', () => {
        const store = new SessionStore();
        store.addWorkspace(a);
        store.addWorkspace(b);
        store.updateWorkspace(a.uri, { lastChatId: 'old' });
        store.updateWorkspaces([
            { uri: a.uri, patch: { lastActive: 42, lastChatId: undefined } },
            { uri: b.uri, patch: { lastActive: 7, lastChatId: 'x' } },
        ], b.uri);

        const fresh = new SessionStore();
        expect(fresh.getWorkspace(a.uri)).toEqual({ uri: a.uri, name: 'a', expanded: true, lastActive: 42 });
        expect(fresh.getWorkspace(b.uri)).toMatchObject({ lastActive: 7, lastChatId: 'x' });
        expect(fresh.getLastActiveUri()).toBe(b.uri);
    });

    it('clearWorkspaces keeps recents', () => {
        const store = new SessionStore();
        store.addRecent(a);
        store.addWorkspace(a);
        store.clearWorkspaces();
        const fresh = new SessionStore();
        expect(fresh.getWorkspaces()).toEqual([]);
        expect(fresh.getRecents().map((r) => r.uri)).toEqual([a.uri]);
    });
});

describe('sameWorkspaceUri', () => {
    const origPlatform = process.platform;

    afterEach(() => {
        Object.defineProperty(process, 'platform', { value: origPlatform });
    });

    it('is case-sensitive on POSIX', () => {
        Object.defineProperty(process, 'platform', { value: 'linux' });
        expect(sameWorkspaceUri('file:///home/user/Proj', 'file:///home/user/proj')).toBe(false);
        expect(sameWorkspaceUri('file:///home/user/proj', 'file:///home/user/proj')).toBe(true);
    });

    it('is case-insensitive on win32 (drive letter and path casing)', () => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        expect(sameWorkspaceUri('file:///C:/Users/Greg/Proj', 'file:///c:/users/greg/proj')).toBe(true);
        expect(sameWorkspaceUri('file:///C:/Users/a', 'file:///C:/Users/b')).toBe(false);
    });
});

describe('workspaceDisplayPath', () => {
    // Assertions are host-platform-aware so they hold on Windows CI too
    // (no ~ shortening there; native separators come from fileURLToPath).
    const isWin = process.platform === 'win32';

    it('returns the raw string for unparseable URIs', () => {
        expect(workspaceDisplayPath('not-a-uri')).toBe('not-a-uri');
    });

    it('shortens the home directory to ~ on POSIX hosts', () => {
        const p = path.join(os.homedir(), 'proj');
        const expected = isWin ? p : '~' + path.sep + 'proj';
        expect(workspaceDisplayPath(pathToFileURL(p).href)).toBe(expected);
    });

    it('decodes percent-encoded characters', () => {
        const p = path.join(os.homedir(), 'My Code');
        const expected = isWin ? p : '~' + path.sep + 'My Code';
        expect(workspaceDisplayPath(pathToFileURL(p).href)).toBe(expected);
    });

    it('leaves paths outside the home directory absolute', () => {
        const p = path.resolve(path.sep, 'opt', 'x');
        expect(workspaceDisplayPath(pathToFileURL(p).href)).toBe(p);
    });
});
