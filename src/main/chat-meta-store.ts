// ============================================================
// Chat metadata store — desktop-only per-chat state on disk
// ============================================================

import * as path from 'path';
import { getDataDir } from './constants';
import { readJsonFile, writeFileAtomic } from './json-file';

/**
 * What the desktop remembers about a chat on top of what the ECA server
 * stores. Chat ids are UUIDs, unique across workspaces, so they key the
 * map on their own.
 *
 * - `pinned` / `archived`: sidebar organisation, desktop-only for now.
 * - `pendingTitle` / `pendingDelete`: a rename or delete the user made
 *   while the chat's workspace was asleep (no server to tell). They are
 *   applied locally right away and sent to the server the next time the
 *   workspace wakes; persisting them means a restart in between doesn't
 *   lose them.
 */
export interface ChatMeta {
    pinned?: boolean;
    archived?: boolean;
    pendingTitle?: string;
    pendingDelete?: boolean;
}

interface ChatMetaFile {
    schemaVersion: 1;
    chats: Record<string, ChatMeta>;
}

function cleanMeta(meta: ChatMeta): ChatMeta | null {
    const out: ChatMeta = {};
    if (meta.pinned === true) out.pinned = true;
    if (meta.archived === true) out.archived = true;
    if (typeof meta.pendingTitle === 'string' && meta.pendingTitle.trim() !== '') {
        out.pendingTitle = meta.pendingTitle;
    }
    if (meta.pendingDelete === true) out.pendingDelete = true;
    return Object.keys(out).length > 0 ? out : null;
}

export class ChatMetaStore {
    private filePath: string;
    private chats = new Map<string, ChatMeta>();

    constructor() {
        this.filePath = path.join(getDataDir(), 'chat-meta.json');
        this.load();
    }

    load(): void {
        this.chats.clear();
        // Missing → start empty; corrupt → moved aside, start empty.
        const data = readJsonFile(this.filePath, 'ChatMetaStore') as Partial<ChatMetaFile> | undefined;
        if (data && typeof data.chats === 'object' && data.chats !== null) {
            for (const [id, meta] of Object.entries(data.chats)) {
                if (!meta || typeof meta !== 'object') continue;
                const cleaned = cleanMeta(meta);
                if (cleaned) this.chats.set(id, cleaned);
            }
        }
    }

    save(): void {
        const data: ChatMetaFile = { schemaVersion: 1, chats: Object.fromEntries(this.chats) };
        try {
            writeFileAtomic(this.filePath, JSON.stringify(data, null, 2));
        } catch (err) {
            console.error('[ChatMetaStore] Failed to save chat-meta.json:', err);
        }
    }

    get(chatId: string): ChatMeta {
        return { ...(this.chats.get(chatId) ?? {}) };
    }

    /** Merge `patch` into a chat's metadata (undefined / false fields clear). */
    update(chatId: string, patch: ChatMeta): ChatMeta {
        const merged = cleanMeta({ ...this.chats.get(chatId), ...patch });
        if (merged) this.chats.set(chatId, merged);
        else this.chats.delete(chatId);
        this.save();
        return merged ?? {};
    }

    /** Forget everything about a chat (it was deleted on the server). */
    remove(chatId: string): void {
        if (this.chats.delete(chatId)) this.save();
    }

    /** Ids of chats with a rename or delete still waiting for their server. */
    pendingChatIds(): string[] {
        return Array.from(this.chats.entries())
            .filter(([, m]) => m.pendingDelete || m.pendingTitle !== undefined)
            .map(([id]) => id);
    }
}
