// ============================================================
// Chat list cache — last known chats of each workspace
// ============================================================

import * as path from 'path';
import { getDataDir } from './constants';
import { readJsonFile, writeFileAtomic } from './json-file';
import { sameWorkspaceUri } from './session-store';

/** A chat as remembered while its workspace's server isn't running. */
export interface CachedChat {
    id: string;
    title: string;
    updatedAt?: number;
    createdAt?: number;
    messageCount?: number;
    model?: string;
}

interface CacheEntry {
    savedAt: number;
    chats: CachedChat[];
}

const MAX_CHATS_PER_WORKSPACE = 500;
const MAX_WORKSPACES = 100;
const SAVE_DEBOUNCE_MS = 1_000;

function isCachedChat(v: unknown): v is CachedChat {
    const c = v as Partial<CachedChat> | null;
    return !!c && typeof c === 'object' && typeof c.id === 'string' && typeof c.title === 'string';
}

/**
 * `chat-cache.json`: for every workspace the desktop has run a server in,
 * the chats its server last reported. Sleeping workspaces list their
 * chats from here (the server is the source of truth again as soon as it
 * wakes), and the empty state / palette use the counts to tell which
 * recent folders have ECA history. A disposable cache — losing it only
 * means sleeping workspaces look empty until they wake.
 */
export class ChatCache {
    private filePath: string;
    private entries = new Map<string, CacheEntry>();
    private saveTimer: NodeJS.Timeout | null = null;

    constructor() {
        this.filePath = path.join(getDataDir(), 'chat-cache.json');
        this.load();
    }

    load(): void {
        this.entries.clear();
        // Missing → start empty; corrupt → moved aside, start empty.
        const data = readJsonFile(this.filePath, 'ChatCache') as { workspaces?: Record<string, Partial<CacheEntry>> } | undefined;
        const workspaces = data && typeof data.workspaces === 'object' && data.workspaces !== null ? data.workspaces : {};
        for (const [uri, entry] of Object.entries(workspaces)) {
            if (!entry || !Array.isArray(entry.chats)) continue;
            this.entries.set(uri, {
                savedAt: typeof entry.savedAt === 'number' ? entry.savedAt : 0,
                chats: entry.chats.filter(isCachedChat),
            });
        }
    }

    private keyFor(uri: string): string | undefined {
        for (const key of this.entries.keys()) {
            if (sameWorkspaceUri(key, uri)) return key;
        }
        return undefined;
    }

    /** Cached chats of a workspace, newest first. */
    get(uri: string): CachedChat[] {
        const key = this.keyFor(uri);
        return key ? this.entries.get(key)!.chats.map((c) => ({ ...c })) : [];
    }

    has(uri: string): boolean {
        return this.keyFor(uri) !== undefined;
    }

    count(uri: string): number {
        const key = this.keyFor(uri);
        return key ? this.entries.get(key)!.chats.length : 0;
    }

    /** Replace a workspace's cached chats. Saved to disk shortly after. */
    set(uri: string, chats: CachedChat[]): void {
        const key = this.keyFor(uri) ?? uri;
        const sorted = [...chats]
            .sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0))
            .slice(0, MAX_CHATS_PER_WORKSPACE)
            .map((c) => ({
                id: c.id,
                title: c.title,
                ...(c.updatedAt !== undefined ? { updatedAt: c.updatedAt } : {}),
                ...(c.createdAt !== undefined ? { createdAt: c.createdAt } : {}),
                ...(c.messageCount !== undefined ? { messageCount: c.messageCount } : {}),
                ...(c.model !== undefined ? { model: c.model } : {}),
            }));
        const prev = this.entries.get(key);
        if (prev && JSON.stringify(prev.chats) === JSON.stringify(sorted)) return;
        this.entries.delete(key); // re-insert so Map order tracks recency
        this.entries.set(key, { savedAt: Date.now(), chats: sorted });
        while (this.entries.size > MAX_WORKSPACES) {
            const oldest = this.entries.keys().next().value as string;
            this.entries.delete(oldest);
        }
        this.scheduleSave();
    }

    private scheduleSave(): void {
        if (this.saveTimer) return;
        this.saveTimer = setTimeout(() => {
            this.saveTimer = null;
            this.save();
        }, SAVE_DEBOUNCE_MS);
        // Don't keep the process alive just for a cache write.
        this.saveTimer.unref?.();
    }

    /** Write any pending change now (call before quitting). */
    flush(): void {
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
            this.save();
        }
    }

    save(): void {
        const data = { schemaVersion: 1, workspaces: Object.fromEntries(this.entries) };
        try {
            writeFileAtomic(this.filePath, JSON.stringify(data));
        } catch (err) {
            console.error('[ChatCache] Failed to save chat-cache.json:', err);
        }
    }
}
