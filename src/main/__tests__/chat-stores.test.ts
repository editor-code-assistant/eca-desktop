import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type * as ConstantsModule from '../constants';

// Redirect getDataDir to a temp directory per test so we never touch
// the real ~/.eca-desktop/ folder.
let tmpDir: string;
vi.mock('../constants', async () => {
    const actual = await vi.importActual<typeof ConstantsModule>('../constants');
    return { ...actual, getDataDir: () => tmpDir };
});

import { ChatMetaStore } from '../chat-meta-store';
import { ChatCache } from '../chat-cache';

beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eca-chat-stores-test-'));
});

afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('ChatMetaStore', () => {
    it('returns an empty object for unknown chats', () => {
        expect(new ChatMetaStore().get('nope')).toEqual({});
    });

    it('merges patches, persists them and drops cleared fields', () => {
        const store = new ChatMetaStore();
        store.update('c1', { pinned: true });
        store.update('c1', { archived: true });
        store.update('c1', { pinned: false });

        const fresh = new ChatMetaStore();
        expect(fresh.get('c1')).toEqual({ archived: true });
    });

    it('forgets a chat entirely once nothing is left', () => {
        const store = new ChatMetaStore();
        store.update('c1', { pinned: true });
        store.update('c1', { pinned: false });
        const data = JSON.parse(fs.readFileSync(path.join(tmpDir, 'chat-meta.json'), 'utf-8'));
        expect(data.chats).toEqual({});
    });

    it('lists chats with pending server operations', () => {
        const store = new ChatMetaStore();
        store.update('pinned-only', { pinned: true });
        store.update('renamed', { pendingTitle: 'New' });
        store.update('deleted', { pendingDelete: true });
        expect(store.pendingChatIds().sort()).toEqual(['deleted', 'renamed']);
    });

    it('ignores blank pending titles and garbage on load', () => {
        fs.writeFileSync(path.join(tmpDir, 'chat-meta.json'), JSON.stringify({
            chats: { a: { pendingTitle: '   ', pinned: 'yes' }, b: null, c: { archived: true } },
        }));
        const store = new ChatMetaStore();
        expect(store.get('a')).toEqual({});
        expect(store.get('c')).toEqual({ archived: true });
    });

    it('remove() deletes the record', () => {
        const store = new ChatMetaStore();
        store.update('c1', { archived: true });
        store.remove('c1');
        expect(new ChatMetaStore().get('c1')).toEqual({});
    });
});

describe('ChatCache', () => {
    const uri = 'file:///work/a';

    it('stores chats newest first and reloads them after a flush', () => {
        const cache = new ChatCache();
        cache.set(uri, [
            { id: 'old', title: 'Old', updatedAt: 1 },
            { id: 'new', title: 'New', updatedAt: 5, messageCount: 3, model: 'm' },
        ]);
        cache.flush();

        const fresh = new ChatCache();
        expect(fresh.get(uri)).toEqual([
            { id: 'new', title: 'New', updatedAt: 5, messageCount: 3, model: 'm' },
            { id: 'old', title: 'Old', updatedAt: 1 },
        ]);
        expect(fresh.count(uri)).toBe(2);
        expect(fresh.has(uri)).toBe(true);
        expect(fresh.has('file:///other')).toBe(false);
    });

    it('debounces writes', () => {
        vi.useFakeTimers();
        const cache = new ChatCache();
        cache.set(uri, [{ id: 'a', title: 'A' }]);
        expect(fs.existsSync(path.join(tmpDir, 'chat-cache.json'))).toBe(false);
        vi.advanceTimersByTime(1_100);
        expect(new ChatCache().get(uri)).toEqual([{ id: 'a', title: 'A' }]);
    });

    it('returns copies so callers cannot mutate the cache', () => {
        const cache = new ChatCache();
        cache.set(uri, [{ id: 'a', title: 'A' }]);
        cache.get(uri)[0].title = 'mutated';
        expect(cache.get(uri)[0].title).toBe('A');
    });

    it('survives a corrupt file, keeping it aside instead of overwriting it', () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        fs.writeFileSync(path.join(tmpDir, 'chat-cache.json'), '{not json');

        const cache = new ChatCache();
        expect(cache.get(uri)).toEqual([]);
        cache.set(uri, [{ id: 'a', title: 'A' }]);
        cache.flush();

        const backups = fs.readdirSync(tmpDir).filter((f) => f.startsWith('chat-cache.json.corrupt-'));
        expect(backups).toHaveLength(1);
        expect(fs.readFileSync(path.join(tmpDir, backups[0]), 'utf-8')).toBe('{not json');
        expect(fs.readdirSync(tmpDir).some((f) => f.includes('.tmp-'))).toBe(false);
        error.mockRestore();
    });
});
