import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ChatOpenedParams, ChatContentReceivedParams, ChatSummary, WorkspaceFolder } from '../protocol';

// Mock electron before importing ChatState
vi.mock('electron', () => ({
    BrowserWindow: vi.fn(),
}));

import { ChatState, PENDING_CHAT_ID } from '../chat-state';

function createState(folders = [{ name: 'test-project', uri: '/tmp/test' }]): ChatState {
    return new ChatState(folders);
}

describe('ChatState', () => {
    let state: ChatState;

    beforeEach(() => {
        state = createState();
    });

    describe('entry management', () => {
        it('should add a new entry', () => {
            state.addOrUpdateEntry('chat-1', { title: 'Hello', status: 'idle' });
            const list = state.getChatListUpdate();
            expect(list.entries).toHaveLength(1);
            expect(list.entries[0]).toMatchObject({
                id: 'chat-1',
                title: 'Hello',
                status: 'idle',
            });
        });

        it('should update an existing entry', () => {
            state.addOrUpdateEntry('chat-1', { title: 'Hello', status: 'idle' });
            state.addOrUpdateEntry('chat-1', { title: 'Updated' });
            const list = state.getChatListUpdate();
            expect(list.entries).toHaveLength(1);
            expect(list.entries[0].title).toBe('Updated');
        });

        it('should preserve existing fields when updating partially', () => {
            state.addOrUpdateEntry('chat-1', { title: 'Hello', status: 'generating' });
            state.addOrUpdateEntry('chat-1', { title: 'Updated' });
            const list = state.getChatListUpdate();
            expect(list.entries[0].status).toBe('generating');
        });

        it('should default title to "New Chat"', () => {
            state.addOrUpdateEntry('chat-1', {});
            const list = state.getChatListUpdate();
            expect(list.entries[0].title).toBe('New Chat');
        });

        it('should update status', () => {
            state.addOrUpdateEntry('chat-1', { title: 'Hello', status: 'idle' });
            state.updateStatus('chat-1', 'generating');
            const list = state.getChatListUpdate();
            expect(list.entries[0].status).toBe('generating');
        });

        it('should ignore updateStatus for non-existent chat', () => {
            state.updateStatus('nonexistent', 'generating');
            const list = state.getChatListUpdate();
            expect(list.entries).toHaveLength(0);
        });

        it('should remove an entry', () => {
            state.addOrUpdateEntry('chat-1', { title: 'Hello' });
            state.removeEntry('chat-1');
            const list = state.getChatListUpdate();
            expect(list.entries).toHaveLength(0);
        });

        it('should clear selectedChatId when removing the selected chat', () => {
            state.addOrUpdateEntry('chat-1', { title: 'Hello' });
            state.selectedChatId = 'chat-1';
            state.removeEntry('chat-1');
            expect(state.selectedChatId).toBeNull();
        });

        it('should return entries in reverse order', () => {
            state.addOrUpdateEntry('chat-1', { title: 'First' });
            state.addOrUpdateEntry('chat-2', { title: 'Second' });
            state.addOrUpdateEntry('chat-3', { title: 'Third' });
            const list = state.getChatListUpdate();
            expect(list.entries.map(e => e.title)).toEqual(['Third', 'Second', 'First']);
        });
    });

    describe('pending new chat', () => {
        it('should add a pending chat placeholder', () => {
            state.addPendingNewChat();
            expect(state.hasPendingChat()).toBe(true);
            expect(state.selectedChatId).toBe(PENDING_CHAT_ID);
        });

        it('should remove pending chat', () => {
            state.addPendingNewChat();
            const removed = state.removePendingChat();
            expect(removed).toBe(true);
            expect(state.hasPendingChat()).toBe(false);
            expect(state.selectedChatId).toBeNull();
        });

        it('should return false when removing non-existent pending chat', () => {
            const removed = state.removePendingChat();
            expect(removed).toBe(false);
        });
    });

    describe('selectedChatId', () => {
        it('should start as null', () => {
            expect(state.selectedChatId).toBeNull();
        });

        it('should get and set', () => {
            state.selectedChatId = 'chat-1';
            expect(state.selectedChatId).toBe('chat-1');
        });
    });

    describe('payload and content caching', () => {
        it('should cache payload for rehydration', () => {
            const payload: ChatOpenedParams = {
                chatId: 'chat-1',
                messages: [],
                title: 'Test',
                status: 'idle',
                models: [],
                selectedModel: null,
            } as ChatOpenedParams;
            state.cachePayload('chat-1', payload);
            // Payload is used during rehydration — test via rehydrate
            const sendFn = vi.fn();
            state.rehydrate(sendFn, [{ name: 'test', uri: '/tmp' }]);
            expect(sendFn).toHaveBeenCalledWith('chat/opened', payload);
        });

        it('should push and replay content events', () => {
            const event = { chatId: 'chat-1', content: 'Hello' } as ChatContentReceivedParams;
            state.pushContentEvent('chat-1', event);
            state.pushContentEvent('chat-1', { chatId: 'chat-1', content: ' world' } as ChatContentReceivedParams);

            const sendFn = vi.fn();
            state.rehydrate(sendFn, [{ name: 'test', uri: '/tmp' }]);
            expect(sendFn).toHaveBeenCalledWith('chat/batchContentReceived', [
                event,
                { chatId: 'chat-1', content: ' world' },
            ]);
        });

        it('should clear content events', () => {
            state.pushContentEvent('chat-1', { chatId: 'chat-1', content: 'x' } as ChatContentReceivedParams);
            state.clearContentEvents('chat-1');

            const sendFn = vi.fn();
            state.rehydrate(sendFn, [{ name: 'test', uri: '/tmp' }]);
            // Should NOT have batchContentReceived calls
            const batchCalls = sendFn.mock.calls.filter(c => c[0] === 'chat/batchContentReceived');
            expect(batchCalls).toHaveLength(0);
        });
    });

    describe('long chats (incrementalUpdates)', () => {
        const ev = (content: Record<string, unknown>, role = 'assistant') =>
            ({ chatId: 'chat-1', role, content }) as unknown as ChatContentReceivedParams;
        const replayed = (s: ChatState) => {
            const out: Array<Record<string, unknown>> = [];
            s.replayChats((type, data) => {
                if (type === 'chat/batchContentReceived') out.push(...(data as Array<{ content: Record<string, unknown> }>).map((e) => e.content));
            });
            return out;
        };
        const meta = { total: 1200, returned: 50, beforeCursor: 'b', afterCursor: null, compactionCursor: null };

        beforeEach(() => {
            state.pushContentEvent('chat-1', ev({ type: 'text', text: 'one', contentId: 'u1' }, 'user'));
            state.pushContentEvent('chat-1', ev({ type: 'toolCallPrepare', id: 't1' }));
            state.pushContentEvent('chat-1', ev({ type: 'toolCalled', id: 't1' }));
            state.pushContentEvent('chat-1', ev({ type: 'text', text: 'answer one' }));
            state.pushContentEvent('chat-1', ev({ type: 'text', text: 'two', contentId: 'u2' }, 'user'));
            state.pushContentEvent('chat-1', ev({ type: 'text', text: 'answer two' }));
        });

        it('drops a rolled-back prompt and all after it', () => {
            state.truncateContentEvents({ chatId: 'chat-1', contentId: 'u2' });
            expect(replayed(state).map((c) => c.text ?? c.type)).toEqual(['one', 'toolCallPrepare', 'toolCalled', 'answer one']);
        });

        it('keeps the flag rolled back to, dropping what came after it', () => {
            state.pushContentEvent('chat-1', ev({ type: 'flag', text: 'Before two', contentId: 'f1', afterContentId: 'u1' }, 'system'));
            state.truncateContentEvents({ chatId: 'chat-1', afterContentId: 'f1' });
            expect(replayed(state).map((c) => c.text ?? c.type)).toEqual(['one', 'Before two']);
        });

        it('drops everything cached when the message is older than the cache', () => {
            state.setHistoryMeta('chat-1', meta);
            state.truncateContentEvents({ chatId: 'chat-1', contentId: 'u0-on-an-older-page' });
            expect(replayed(state)).toEqual([]);
            // The page it was opened with is gone: none of it is loaded.
            expect(state.getHistoryMeta('chat-1')).toEqual({ ...meta, returned: 0 });
        });

        it('puts an added flag right after its message, or nowhere when it is not cached', () => {
            state.pushContentEvent('chat-1', ev({ type: 'flag', text: 'After the read', contentId: 'f1', afterContentId: 't1' }, 'system'));
            state.pushContentEvent('chat-1', ev({ type: 'flag', text: 'Lost', contentId: 'f2', afterContentId: 'nope' }, 'system'));
            expect(replayed(state).map((c) => c.text ?? c.type))
                .toEqual(['one', 'toolCallPrepare', 'toolCalled', 'After the read', 'answer one', 'two', 'answer two']);
        });

        it('replays where the cached messages sit in the history, until the chat is cleared', () => {
            state.setHistoryMeta('chat-1', meta);
            const sendFn = vi.fn();
            state.replayChats(sendFn);
            const types = sendFn.mock.calls.map((c) => c[0]);
            expect(types.indexOf('chat/historyMeta')).toBeGreaterThan(types.indexOf('chat/batchContentReceived'));
            expect(sendFn).toHaveBeenCalledWith('chat/historyMeta', { chatId: 'chat-1', meta });

            state.clearContentEvents('chat-1');
            expect(state.getHistoryMeta('chat-1')).toBeUndefined();
        });
    });

    describe('rehydrate', () => {
        it('should send workspace folders first', () => {
            const sendFn = vi.fn();
            const folders: WorkspaceFolder[] = [{ name: 'myproject', uri: '/home/user/myproject' }];
            state.rehydrate(sendFn, folders);
            expect(sendFn.mock.calls[0]).toEqual(['server/setWorkspaceFolders', folders]);
        });

        it('should restore selected chat', () => {
            const payload = { chatId: 'chat-1', messages: [], title: 'T', status: 'idle', models: [], selectedModel: null } as ChatOpenedParams;
            state.cachePayload('chat-1', payload);
            state.selectedChatId = 'chat-1';

            const sendFn = vi.fn();
            state.rehydrate(sendFn, []);
            const selectCalls = sendFn.mock.calls.filter(c => c[0] === 'chat/selectChat');
            expect(selectCalls).toHaveLength(1);
            expect(selectCalls[0][1]).toBe('chat-1');
        });

        it('should not restore selection for non-cached chat', () => {
            state.selectedChatId = 'chat-999';

            const sendFn = vi.fn();
            state.rehydrate(sendFn, []);
            const selectCalls = sendFn.mock.calls.filter(c => c[0] === 'chat/selectChat');
            expect(selectCalls).toHaveLength(0);
        });

        it('clears each chat before replaying it, as the server\'s chat/open does', () => {
            const payload = { chatId: 'chat-1', title: 'T' } as ChatOpenedParams;
            const event = { chatId: 'chat-1', role: 'assistant', content: { type: 'text', text: 'x' } } as unknown as ChatContentReceivedParams;
            state.cachePayload('chat-1', payload);
            state.pushContentEvent('chat-1', event);

            const sendFn = vi.fn();
            state.replayChats(sendFn);
            expect(sendFn.mock.calls).toEqual([
                ['chat/cleared', { chatId: 'chat-1', messages: true }],
                ['chat/opened', payload],
                ['chat/batchContentReceived', [event]],
            ]);
        });

        it('replays a subagent\'s events after its parent\'s, without clearing the subagent', () => {
            const sub = { chatId: 'sub-1', parentChatId: 'chat-1', role: 'assistant', content: { type: 'text', text: 's' } } as unknown as ChatContentReceivedParams;
            const parent = { chatId: 'chat-1', role: 'assistant', content: { type: 'text', text: 'p' } } as unknown as ChatContentReceivedParams;
            state.markAsSubagent('sub-1', 'chat-1');
            // The subagent's events got cached first (e.g. the parent was re-opened since).
            state.pushContentEvent('sub-1', sub);
            state.pushContentEvent('chat-1', parent);

            const sendFn = vi.fn();
            state.replayChats(sendFn);
            expect(sendFn.mock.calls.filter((c) => c[0] === 'chat/cleared').map((c) => c[1])).toEqual([{ chatId: 'chat-1', messages: true }]);
            expect(sendFn.mock.calls.filter((c) => c[0] === 'chat/batchContentReceived').map((c) => c[1])).toEqual([[parent], [sub]]);
        });

        it('ends the same whether it replays once or twice', () => {
            state.cachePayload('chat-1', { chatId: 'chat-1' } as ChatOpenedParams);
            for (const text of ['a', 'b', 'c']) {
                state.pushContentEvent('chat-1', { chatId: 'chat-1', role: 'assistant', content: { type: 'text', text } } as unknown as ChatContentReceivedParams);
            }
            // The webview's semantics: content appends, a messages clear empties.
            let messages: unknown[] = [];
            const webview = (type: string, data: unknown) => {
                if (type === 'chat/cleared' && (data as { messages?: boolean }).messages) messages = [];
                if (type === 'chat/batchContentReceived') messages = [...messages, ...(data as unknown[])];
            };
            state.rehydrate(webview, []);
            const once = messages;
            state.rehydrate(webview, []);
            expect(messages).toEqual(once);
            expect(messages).toHaveLength(3);
        });
    });

    describe('workspace folder name', () => {
        it('should use folder name from workspace folders', () => {
            const s = createState([{ name: 'my-project', uri: '/home/user/my-project' }]);
            s.addOrUpdateEntry('chat-1', { title: 'Test' });
            const list = s.getChatListUpdate();
            expect(list.entries[0].workspaceFolderName).toBe('my-project');
            expect(list.activeWorkspaceFolderName).toBe('my-project');
        });
    });

    describe('addServerKnownEntries', () => {
        const summary = (overrides: Partial<ChatSummary> = {}): ChatSummary => ({
            id: 'cold-1',
            title: 'Prior session',
            status: 'idle',
            messageCount: 2,
            ...overrides,
        });

        it('populates the sidebar from a chat/list response', () => {
            state.addServerKnownEntries([
                summary({ id: 'a', title: 'First' }),
                summary({ id: 'b', title: 'Second' }),
            ]);
            const ids = state.getChatListUpdate().entries.map(e => e.id);
            expect(ids).toContain('a');
            expect(ids).toContain('b');
        });

        it('does not overwrite richer state on existing entries', () => {
            state.addOrUpdateEntry('a', { title: 'Live title', status: 'generating' });
            state.addServerKnownEntries([summary({ id: 'a', title: 'Server title', status: 'idle' })]);
            const entry = state.getChatListUpdate().entries.find(e => e.id === 'a');
            expect(entry?.title).toBe('Live title');
            expect(entry?.status).toBe('generating');
        });

        it('skips subagent chats', () => {
            state.markAsSubagent('sub-1');
            state.addServerKnownEntries([summary({ id: 'sub-1' })]);
            const ids = state.getChatListUpdate().entries.map(e => e.id);
            expect(ids).not.toContain('sub-1');
        });

        it('skips inline chats (side questions) unless the sidebar listed them already', () => {
            // `opened`: a side question opened as a chat last time (the cache has it).
            state.addCachedEntries([{ id: 'opened', title: 'Opened aside' }]);
            state.addServerKnownEntries([
                summary({ id: 'aside', kind: 'inline' }),
                summary({ id: 'opened', title: 'Opened aside', kind: 'inline' }),
                summary({ id: 'regular' }),
            ]);
            expect(state.getChatListUpdate().entries.map(e => e.id).sort()).toEqual(['opened', 'regular']);
            expect(state.dropStaleCachedEntries()).toEqual([]);
        });

        it('is a no-op for an empty input', () => {
            state.addServerKnownEntries([]);
            expect(state.getChatListUpdate().entries).toHaveLength(0);
        });

        it('surfaces the server-sorted (newest-first) list with newest on top', () => {
            // Server sends desc by updatedAt: [newest, …, oldest]
            state.addServerKnownEntries([
                summary({ id: 'c-new', title: 'Newest', updatedAt: 300 }),
                summary({ id: 'b-mid', title: 'Middle', updatedAt: 200 }),
                summary({ id: 'a-old', title: 'Oldest', updatedAt: 100 }),
            ]);
            const ids = state.getChatListUpdate().entries.map(e => e.id);
            expect(ids).toEqual(['c-new', 'b-mid', 'a-old']);
        });

        it('propagates updatedAt from each summary onto the sidebar entry', () => {
            state.addServerKnownEntries([
                summary({ id: 'x', updatedAt: 12345 }),
                summary({ id: 'y', updatedAt: 67890 }),
            ]);
            const entries = state.getChatListUpdate().entries;
            const x = entries.find(e => e.id === 'x');
            const y = entries.find(e => e.id === 'y');
            expect(x?.updatedAt).toBe(12345);
            expect(y?.updatedAt).toBe(67890);
        });
    });

    describe('updatedAt handling on addOrUpdateEntry', () => {
        it('defaults to a recent timestamp for brand-new entries', () => {
            const before = Date.now();
            state.addOrUpdateEntry('fresh', { title: 'Fresh' });
            const after = Date.now();
            const entry = state.getChatListUpdate().entries.find(e => e.id === 'fresh');
            expect(entry?.updatedAt).toBeGreaterThanOrEqual(before);
            expect(entry?.updatedAt).toBeLessThanOrEqual(after);
        });

        it('preserves existing updatedAt when a partial update has none', () => {
            state.addOrUpdateEntry('x', { title: 'First', updatedAt: 9999 });
            state.addOrUpdateEntry('x', { title: 'Second' });
            const entry = state.getChatListUpdate().entries.find(e => e.id === 'x');
            expect(entry?.updatedAt).toBe(9999);
            expect(entry?.title).toBe('Second');
        });

        it('applies an explicit updatedAt on update', () => {
            state.addOrUpdateEntry('x', { title: 'First', updatedAt: 1000 });
            state.addOrUpdateEntry('x', { updatedAt: 5000 });
            const entry = state.getChatListUpdate().entries.find(e => e.id === 'x');
            expect(entry?.updatedAt).toBe(5000);
        });
    });

    describe('hasBeenOpened', () => {
        it('returns false for an entry added only via chat/list', () => {
            state.addServerKnownEntries([{
                id: 'cold', status: 'idle', messageCount: 1, title: 'Cold',
            } as ChatSummary]);
            expect(state.hasBeenOpened('cold')).toBe(false);
        });

        it('returns true once a chat/opened payload has been cached', () => {
            const payload: ChatOpenedParams = {
                chatId: 'warm',
                messages: [],
                title: 'Warm',
                status: 'idle',
                models: [],
                selectedModel: null,
            } as ChatOpenedParams;
            state.cachePayload('warm', payload);
            expect(state.hasBeenOpened('warm')).toBe(true);
        });
    });

    describe('pending tool-call approvals', () => {
        it('overlays status as "waiting-approval" when a tool call is pending', () => {
            state.addOrUpdateEntry('c1', { title: 'x', status: 'generating' });
            state.markToolCallWaitingApproval('c1', 'tool-1');
            const entry = state.getChatListUpdate().entries.find(e => e.id === 'c1');
            expect(entry?.status).toBe('waiting-approval');
        });

        it('does not mutate the stored entry — override is read-only', () => {
            state.addOrUpdateEntry('c1', { title: 'x', status: 'generating' });
            state.markToolCallWaitingApproval('c1', 'tool-1');
            // Read once (overlay applies)
            state.getChatListUpdate();
            // Clearing the overlay should restore the underlying status
            state.markToolCallNotWaitingApproval('c1', 'tool-1');
            const entry = state.getChatListUpdate().entries.find(e => e.id === 'c1');
            expect(entry?.status).toBe('generating');
        });

        it('clears the overlay once every pending tool call has resolved', () => {
            state.addOrUpdateEntry('c1', { title: 'x', status: 'generating' });
            state.markToolCallWaitingApproval('c1', 'tool-1');
            state.markToolCallWaitingApproval('c1', 'tool-2');

            // Only one resolved → still waiting
            state.markToolCallNotWaitingApproval('c1', 'tool-1');
            expect(state.hasPendingApproval('c1')).toBe(true);
            expect(state.getChatListUpdate().entries[0].status).toBe('waiting-approval');

            // Last one resolved → overlay lifts
            state.markToolCallNotWaitingApproval('c1', 'tool-2');
            expect(state.hasPendingApproval('c1')).toBe(false);
            expect(state.getChatListUpdate().entries[0].status).toBe('generating');
        });

        it('markToolCallNotWaitingApproval on an unknown chat/tool is a no-op', () => {
            expect(() => state.markToolCallNotWaitingApproval('nope', 'nope')).not.toThrow();
            expect(state.hasPendingApproval('nope')).toBe(false);
        });

        it('removeEntry clears pending approvals for that chat', () => {
            state.addOrUpdateEntry('c1', { title: 'x' });
            state.markToolCallWaitingApproval('c1', 'tool-1');
            state.removeEntry('c1');
            expect(state.hasPendingApproval('c1')).toBe(false);
        });

        it('markAsSubagent drops any previously-tracked approvals', () => {
            state.addOrUpdateEntry('c1', { title: 'x' });
            state.markToolCallWaitingApproval('c1', 'tool-1');
            state.markAsSubagent('c1');
            expect(state.hasPendingApproval('c1')).toBe(false);
        });

        it('markToolCallWaitingApproval is a no-op for subagent chats', () => {
            state.markAsSubagent('sub-1');
            state.markToolCallWaitingApproval('sub-1', 'tool-1');
            expect(state.hasPendingApproval('sub-1')).toBe(false);
        });
    });

    describe('subagent guard', () => {
        it('addOrUpdateEntry becomes a no-op once a chat is marked as a subagent', () => {
            state.markAsSubagent('sub-1');
            state.addOrUpdateEntry('sub-1', { title: 'Should not appear' });
            const ids = state.getChatListUpdate().entries.map(e => e.id);
            expect(ids).not.toContain('sub-1');
        });

        it('markAsSubagent removes an entry that was already recorded', () => {
            // Simulate the race: a metadata event creates the entry before
            // we learn the chat is a subagent.
            state.addOrUpdateEntry('late', { title: 'Leaked title' });
            expect(state.getChatListUpdate().entries.map(e => e.id)).toContain('late');

            state.markAsSubagent('late');
            expect(state.getChatListUpdate().entries.map(e => e.id)).not.toContain('late');
        });

        it('markAsSubagent clears selectedChatId when it matched the removed entry', () => {
            state.addOrUpdateEntry('late', { title: 'Leaked' });
            state.selectedChatId = 'late';

            state.markAsSubagent('late');
            expect(state.selectedChatId).toBeNull();
        });

        it('markAsSubagent leaves selectedChatId alone when it points elsewhere', () => {
            state.addOrUpdateEntry('keep', { title: 'Keep me' });
            state.addOrUpdateEntry('late', { title: 'Leaked' });
            state.selectedChatId = 'keep';

            state.markAsSubagent('late');
            expect(state.selectedChatId).toBe('keep');
        });
    });

    describe('side questions (Ask aside)', () => {
        it('stay out of the sidebar until opened as a chat', () => {
            state.markAside('aside-1');
            state.cachePayload('aside-1', { chatId: 'aside-1', title: 'Does it scale?' } as ChatOpenedParams);
            state.addOrUpdateEntry('aside-1', { title: 'Does it scale?' });
            expect(state.hasEntry('aside-1')).toBe(false);
            expect(state.getCacheableChats()).toEqual([]);

            expect(state.promoteAside('aside-1')).toBe(true);
            expect(state.isAside('aside-1')).toBe(false);
            expect(state.getEntry('aside-1')).toMatchObject({ title: 'Does it scale?', status: 'idle' });
            expect(state.getCacheableChats().map((c) => c.id)).toEqual(['aside-1']);
        });

        it('promoteAside leaves other chats alone', () => {
            state.addOrUpdateEntry('c1', { title: 'One', updatedAt: 5 });
            expect(state.promoteAside('c1')).toBe(false);
            expect(state.promoteAside('unknown')).toBe(false);
            expect(state.getEntry('c1')).toMatchObject({ title: 'One', updatedAt: 5 });
            expect(state.hasEntry('unknown')).toBe(false);
        });
    });

    describe('workspace id', () => {
        it('tags every entry with the workspace id when given one', () => {
            const tagged = new ChatState([{ name: 'p', uri: 'file:///p' }], 'ws-1');
            tagged.addOrUpdateEntry('a', { title: 'A' });
            expect(tagged.getChatListUpdate().entries[0].workspaceId).toBe('ws-1');
        });

        it('omits it otherwise', () => {
            state.addOrUpdateEntry('a', { title: 'A' });
            expect(state.getChatListUpdate().entries[0]).not.toHaveProperty('workspaceId');
        });
    });

    describe('cached entries (sleeping workspace)', () => {
        it('lists cached chats newest first, all idle', () => {
            state.addCachedEntries([
                { id: 'new', title: 'Newer', updatedAt: 200, messageCount: 4, model: 'm' },
                { id: 'old', title: 'Older', updatedAt: 100 },
            ]);
            const entries = state.getChatListUpdate().entries;
            expect(entries.map((e) => e.id)).toEqual(['new', 'old']);
            expect(entries[0]).toMatchObject({ status: 'idle', messageCount: 4, model: 'm', updatedAt: 200 });
        });

        it('never overrides a live entry', () => {
            state.addOrUpdateEntry('a', { title: 'Live', status: 'running' });
            state.addCachedEntries([{ id: 'a', title: 'Cached' }]);
            expect(state.getEntry('a')).toMatchObject({ title: 'Live', status: 'running' });
        });

        it('the live server list replaces cached entries wholesale', () => {
            state.addCachedEntries([{ id: 'a', title: 'Stale title', updatedAt: 1 }]);
            state.addServerKnownEntries([{ id: 'a', title: 'Fresh title', status: 'idle', messageCount: 9, updatedAt: 5 }]);
            expect(state.getEntry('a')).toMatchObject({ title: 'Fresh title', messageCount: 9, updatedAt: 5 });
            // No longer considered cached: nothing to drop.
            expect(state.dropStaleCachedEntries()).toEqual([]);
        });

        it('drops cached entries the server no longer reports', () => {
            state.addCachedEntries([{ id: 'kept', title: 'K' }, { id: 'gone', title: 'G' }]);
            state.addServerKnownEntries([{ id: 'kept', title: 'K', status: 'idle', messageCount: 1 }]);
            expect(state.dropStaleCachedEntries()).toEqual(['gone']);
            expect(state.getChatListUpdate().entries.map((e) => e.id)).toEqual(['kept']);
        });

        it('getCacheableChats skips the placeholder and hidden chats', () => {
            state.addOrUpdateEntry('a', { title: 'A', updatedAt: 1 });
            state.addOrUpdateEntry('b', { title: 'B', updatedAt: 2 });
            state.addPendingNewChat();
            state.hide('a');
            expect(state.getCacheableChats()).toEqual([{ id: 'b', title: 'B', updatedAt: 2 }]);
        });
    });

    describe('unread', () => {
        it('overlays unread on the entry until cleared', () => {
            state.addOrUpdateEntry('a', { title: 'A' });
            state.markUnread('a');
            expect(state.getChatListUpdate().entries[0].unread).toBe(true);
            expect(state.clearUnread('a')).toBe(true);
            expect(state.getChatListUpdate().entries[0]).not.toHaveProperty('unread');
        });

        it('ignores unknown chats and the placeholder', () => {
            state.markUnread('nope');
            state.addPendingNewChat();
            state.markUnread(PENDING_CHAT_ID);
            expect(state.isUnread('nope')).toBe(false);
            expect(state.isUnread(PENDING_CHAT_ID)).toBe(false);
        });

        it('removeEntry forgets it', () => {
            state.addOrUpdateEntry('a', { title: 'A' });
            state.markUnread('a');
            state.removeEntry('a');
            state.addOrUpdateEntry('a', { title: 'A again' });
            expect(state.isUnread('a')).toBe(false);
        });
    });

    describe('hidden chats (pending delete)', () => {
        it('are left out of the list but still known', () => {
            state.addOrUpdateEntry('a', { title: 'A' });
            state.addOrUpdateEntry('b', { title: 'B' });
            state.selectedChatId = 'a';
            state.hide('a');
            expect(state.getChatListUpdate().entries.map((e) => e.id)).toEqual(['b']);
            expect(state.hasEntry('a')).toBe(true);
            expect(state.selectedChatId).toBeNull();

            state.unhide('a');
            expect(state.getChatListUpdate().entries.map((e) => e.id)).toEqual(['b', 'a']);
        });
    });

    describe('runtime state', () => {
        it('hasBusyChats sees running chats and pending approvals', () => {
            state.addOrUpdateEntry('a', { title: 'A', status: 'idle' });
            expect(state.hasBusyChats()).toBe(false);
            state.updateStatus('a', 'running');
            expect(state.hasBusyChats()).toBe(true);
            state.updateStatus('a', 'idle');
            state.markToolCallWaitingApproval('a', 't1');
            expect(state.hasBusyChats()).toBe(true);
        });

        it('resetRuntimeState makes everything idle and clears approvals', () => {
            state.addOrUpdateEntry('a', { title: 'A', status: 'running' });
            state.markToolCallWaitingApproval('a', 't1');
            state.resetRuntimeState();
            expect(state.getEntry('a')?.status).toBe('idle');
            expect(state.hasPendingApproval('a')).toBe(false);
            expect(state.hasBusyChats()).toBe(false);
        });

        it('resetRuntimeState reports the interrupted chats and tool calls', () => {
            state.addOrUpdateEntry('a', { title: 'A', status: 'generating' });
            state.addOrUpdateEntry('b', { title: 'B', status: 'idle' });
            state.addOrUpdateEntry('c', { title: 'C', status: 'idle' });
            state.markToolCallWaitingApproval('c', 't1');
            state.markToolCallWaitingApproval('c', 't2');

            const interrupted = state.resetRuntimeState();

            expect(interrupted.busyChatIds.sort()).toEqual(['a', 'c']);
            expect(interrupted.pendingToolCalls).toEqual([
                { chatId: 'c', toolCallId: 't1' },
                { chatId: 'c', toolCallId: 't2' },
            ]);
            expect(state.resetRuntimeState()).toEqual({ busyChatIds: [], pendingToolCalls: [] });
        });

        it('findToolCallContent returns the latest cached content of a tool call', () => {
            const ev = (content: Record<string, unknown>): ChatContentReceivedParams => ({ chatId: 'a', role: 'assistant', content });
            state.pushContentEvent('a', ev({ type: 'toolCallPrepare', id: 't1', name: 'edit_file' }));
            state.pushContentEvent('a', ev({ type: 'text', text: 'hi' }));
            state.pushContentEvent('a', ev({ type: 'toolCallRun', id: 't1', name: 'edit_file', manualApproval: true }));
            state.pushContentEvent('a', ev({ type: 'toolCallRun', id: 't2', name: 'shell' }));

            expect(state.findToolCallContent('a', 't1')).toMatchObject({ type: 'toolCallRun', id: 't1', manualApproval: true });
            expect(state.findToolCallContent('a', 't3')).toBeUndefined();
            expect(state.findToolCallContent('b', 't1')).toBeUndefined();
        });

        it('setTitle renames an entry', () => {
            state.addOrUpdateEntry('a', { title: 'A' });
            state.setTitle('a', 'Renamed');
            expect(state.getEntry('a')?.title).toBe('Renamed');
        });
    });
});
