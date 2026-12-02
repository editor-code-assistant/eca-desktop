// ============================================================
// Chat state management — sidebar entries + rehydration cache
// ============================================================

import * as path from 'path';
import type { ChatEntry, ChatHistoryMeta, ChatOpenedParams, ChatContentReceivedParams, ChatSummary, ChatTruncatedParams, WorkspaceFolder } from './protocol';

/** Sentinel ID for the placeholder "New Chat" sidebar entry before a prompt is sent. */
export const PENDING_CHAT_ID = '__pending_new_chat__';

/** A chat status meaning the server is working on it. */
export function isBusyStatus(status: string | undefined): boolean {
    return status === 'running' || status === 'generating' || status === 'stopping';
}

/**
 * The last content event of the message `id` names — a prompt or flag
 * (`contentId`), or a tool call, reasoning… (`id`, over several events).
 */
function lastIndexOfMessage(events: ChatContentReceivedParams[], id: string): number {
    for (let i = events.length - 1; i >= 0; i--) {
        const content = events[i].content as { contentId?: unknown; id?: unknown } | undefined;
        if (content?.contentId === id || content?.id === id) return i;
    }
    return -1;
}

/**
 * Manages chat list state for the sidebar and caches chat payloads
 * and content events so the renderer can be rehydrated after reload.
 */
export class ChatState {
    private entries = new Map<string, ChatEntry>();
    private payloads = new Map<string, ChatOpenedParams>();
    private contentEvents = new Map<string, ChatContentReceivedParams[]>();
    /**
     * Chats opened with only their newest messages: where those sit in
     * the whole history (the webview pages older ones itself). The cached
     * content events are always the newest, contiguous part of a chat.
     */
    private historyMeta = new Map<string, ChatHistoryMeta>();
    private subagentChatIds = new Set<string>();
    /** Subagent chat → the chat that started it (`parentChatId`). */
    private subagentParents = new Map<string, string>();
    /** Side questions asked from another chat (see markAside). */
    private asideChatIds = new Set<string>();
    /** Forks requested whose `chat/opened` hasn't come yet (see expectBackgroundOpen). */
    private backgroundOpens = 0;
    /**
     * Tool calls awaiting manual user approval, keyed by the top-level
     * chat they block (a subagent's calls count for the chat that started
     * it): toolCallId → id of the chat the call belongs to. Populated from
     * `toolCallRun` content events (with manualApproval=true) and cleared
     * when the tool transitions to running / rejected / called. Drives the
     * sidebar's "waiting-approval" status (see `getChatListUpdate`).
     */
    private pendingApprovals = new Map<string, Map<string, string>>();
    /** Chats that finished while the user was looking elsewhere. */
    private unread = new Set<string>();
    /** Chats hidden from the sidebar while their deletion is pending (undo window). */
    private hidden = new Set<string>();
    /**
     * Entries seeded from the on-disk chat cache while the workspace was
     * asleep. The live server list is authoritative for them: it replaces
     * their fields and drops the ones the server no longer knows.
     */
    private cachedIds = new Set<string>();
    private _selectedChatId: string | null = null;
    private workspaceFolderName: string;

    constructor(workspaceFolders: WorkspaceFolder[], private workspaceId?: string) {
        this.workspaceFolderName = workspaceFolders[0]?.name || path.basename(process.cwd());
    }

    get selectedChatId(): string | null {
        return this._selectedChatId;
    }

    set selectedChatId(id: string | null) {
        this._selectedChatId = id;
    }

    // ── Subagent tracking ──

    /**
     * Mark a chat as belonging to a subagent so it never appears in the
     * sidebar. Also cleans up any entry that had already been recorded — an
     * entry-creating event (e.g. a metadata content event with a title) can
     * in theory reach us before the chat/opened that tells us it's a
     * subagent.
     */
    markAsSubagent(chatId: string, parentChatId?: string): void {
        this.subagentChatIds.add(chatId);
        if (parentChatId && parentChatId !== chatId) this.subagentParents.set(chatId, parentChatId);
        if (this.entries.has(chatId)) {
            this.entries.delete(chatId);
        }
        // Approvals tracked before we knew it's a subagent: they belong to
        // the chat that started it.
        const tracked = this.pendingApprovals.get(chatId);
        this.pendingApprovals.delete(chatId);
        for (const [toolCallId, origin] of tracked ?? []) {
            this.markToolCallWaitingApproval(origin, toolCallId);
        }
        if (this._selectedChatId === chatId) {
            this._selectedChatId = null;
        }
    }

    /** Returns true if this chat belongs to a subagent. */
    isSubagent(chatId: string): boolean {
        return this.subagentChatIds.has(chatId);
    }

    // ── Chats made in the background (forks, side questions) ──

    /**
     * A side question ("Ask aside", `chat/inlinePrompt`) answered in the
     * side panel of the chat it came from: it stays out of the sidebar
     * until opened as a chat (promoteAside), opening it never takes the
     * user there, and finishing it doesn't make it unread.
     */
    markAside(chatId: string): void {
        this.asideChatIds.add(chatId);
    }

    isAside(chatId: string): boolean {
        return this.asideChatIds.has(chatId);
    }

    /**
     * "Open as a chat": the side question becomes a chat of its own, in
     * the sidebar under the title its `chat/opened` gave. False when it
     * wasn't a side question.
     */
    promoteAside(chatId: string): boolean {
        if (!this.asideChatIds.delete(chatId)) return false;
        this.addOrUpdateEntry(chatId, { title: this.payloads.get(chatId)?.title ?? 'New Chat', updatedAt: Date.now() });
        return true;
    }

    /** A fork is on its way: the next new chat opened shows in the sidebar without being selected. */
    expectBackgroundOpen(): void {
        this.backgroundOpens += 1;
    }

    /** Consume one expected background open (true when there was one). */
    takeBackgroundOpen(): boolean {
        if (this.backgroundOpens <= 0) return false;
        this.backgroundOpens -= 1;
        return true;
    }

    /** The fork answered: nothing more is expected. */
    clearBackgroundOpens(): void {
        this.backgroundOpens = 0;
    }

    /**
     * The top-level chat a chat belongs to: itself, or for a subagent's
     * chat the chat that (transitively) started it. Subagents ask for
     * approvals on behalf of that chat.
     */
    ownerOf(chatId: string): string {
        let id = chatId;
        // Bounded walk: a malformed parent cycle can't hang us.
        for (let depth = 0; depth < 16; depth++) {
            const parent = this.subagentParents.get(id);
            if (!parent) break;
            id = parent;
        }
        return id;
    }

    // ── Entry management ──

    addOrUpdateEntry(chatId: string, partial: Partial<ChatEntry>): void {
        // Subagent chats never surface in the sidebar, side questions only
        // once opened as a chat — guarding here (rather than at each call
        // site) keeps all entry-creating code paths safe without each
        // caller having to remember the rule.
        if (this.subagentChatIds.has(chatId) || this.asideChatIds.has(chatId)) return;

        const existing = this.entries.get(chatId);
        // updatedAt policy:
        // - explicit value from the caller always wins,
        // - otherwise keep whatever was already there,
        // - otherwise (brand-new entry with no server timestamp) default to
        //   "now" so the sidebar can show a sensible date even for chats
        //   created optimistically in the current session.
        const updatedAt =
            partial.updatedAt ?? existing?.updatedAt ?? (existing ? undefined : Date.now());
        this.entries.set(chatId, {
            id: chatId,
            title: partial.title ?? existing?.title ?? 'New Chat',
            status: partial.status ?? existing?.status ?? 'idle',
            workspaceFolderName: partial.workspaceFolderName ?? this.workspaceFolderName,
            ...(updatedAt !== undefined ? { updatedAt } : {}),
        });
    }

    /**
     * Populate the sidebar with chat summaries returned by `chat/list`.
     *
     * Intended for app start-up: server-known chats appear in the sidebar
     * immediately, without their message history. The payloads/contentEvents
     * caches are intentionally left untouched — selecting one of these
     * "cold" entries should trigger a `chat/open` so the server streams the
     * content via the normal notification channels.
     *
     * Existing entries for the same chatId keep any richer state they already
     * have (e.g. a `generating` status from a live stream): we only fill in
     * fields that are currently missing.
     */
    addServerKnownEntries(summaries: ChatSummary[]): void {
        // The server returns chats sorted newest-first (desc by updatedAt),
        // but the client's Map-order invariant is "most-recently-touched lives
        // at the end". `getChatListUpdate` then `.reverse()`s so the newest
        // ends up at the top of the sidebar. To preserve that invariant we
        // must insert from oldest to newest, hence the reversed iteration.
        for (let i = summaries.length - 1; i >= 0; i--) {
            const summary = summaries[i];
            if (this.subagentChatIds.has(summary.id)) continue;
            // Side questions and editors' inline prompts stay out of the
            // sidebar, unless it lists them already (opened as a chat; the
            // on-disk cache remembers those across restarts).
            if (summary.kind === 'inline' && !this.entries.has(summary.id)) continue;
            // An entry seeded from the cache is stale by definition — the
            // live server summary replaces it wholesale.
            const fromCache = this.cachedIds.delete(summary.id);
            const existing = fromCache ? undefined : this.entries.get(summary.id);
            // If there's already a richer entry (e.g. live generating chat),
            // keep its status/title unless we have nothing yet.
            const messageCount = summary.messageCount ?? existing?.messageCount;
            const model = summary.model ?? existing?.model;
            // Untouched chats may only carry a creation date.
            const serverUpdatedAt = summary.updatedAt ?? summary.createdAt;
            this.entries.set(summary.id, {
                id: summary.id,
                title: existing?.title ?? summary.title ?? 'New Chat',
                status: existing?.status ?? summary.status ?? 'idle',
                workspaceFolderName: existing?.workspaceFolderName ?? this.workspaceFolderName,
                // Prefer the server's updatedAt (authoritative last-touched) so
                // the sidebar can display a correct date even for chats that
                // haven't been opened in this session yet.
                ...(serverUpdatedAt !== undefined || existing?.updatedAt !== undefined
                    ? { updatedAt: serverUpdatedAt ?? existing?.updatedAt }
                    : {}),
                ...(messageCount !== undefined ? { messageCount } : {}),
                ...(model !== undefined ? { model } : {}),
            });
        }
    }

    /**
     * Seed the sidebar with chats remembered from the last time this
     * workspace's server ran, so a sleeping workspace still lists its
     * chats. Never overrides live entries; statuses are always idle (no
     * server, nothing can be running).
     */
    addCachedEntries(chats: Array<{ id: string; title: string; updatedAt?: number; messageCount?: number; model?: string }>): void {
        for (let i = chats.length - 1; i >= 0; i--) {
            const chat = chats[i];
            if (this.subagentChatIds.has(chat.id) || this.entries.has(chat.id)) continue;
            this.entries.set(chat.id, {
                id: chat.id,
                title: chat.title || 'New Chat',
                status: 'idle',
                workspaceFolderName: this.workspaceFolderName,
                ...(chat.updatedAt !== undefined ? { updatedAt: chat.updatedAt } : {}),
                ...(chat.messageCount !== undefined ? { messageCount: chat.messageCount } : {}),
                ...(chat.model !== undefined ? { model: chat.model } : {}),
            });
            this.cachedIds.add(chat.id);
        }
    }

    /**
     * After the live server list has been merged: the cache-seeded (or
     * stale) entries it didn't confirm — chats deleted elsewhere meanwhile.
     */
    staleCachedIds(): string[] {
        return Array.from(this.cachedIds);
    }

    /**
     * After the live server list has been merged: drop cache-seeded
     * entries the server didn't report (deleted elsewhere meanwhile).
     * Returns the ids removed.
     */
    dropStaleCachedEntries(): string[] {
        const stale = Array.from(this.cachedIds);
        for (const id of stale) this.removeEntry(id);
        this.cachedIds.clear();
        return stale;
    }

    /** Chats known to this workspace, newest first, for the on-disk cache. */
    getCacheableChats(): Array<{ id: string; title: string; updatedAt?: number; messageCount?: number; model?: string }> {
        return Array.from(this.entries.values())
            .reverse()
            .filter((e) => e.id !== PENDING_CHAT_ID && !this.hidden.has(e.id))
            .map((e) => ({
                id: e.id,
                title: e.title,
                ...(e.updatedAt !== undefined ? { updatedAt: e.updatedAt } : {}),
                ...(e.messageCount !== undefined ? { messageCount: e.messageCount } : {}),
                ...(e.model !== undefined ? { model: e.model } : {}),
            }));
    }

    /** True when the chat has an entry here (hidden or not). */
    hasEntry(chatId: string): boolean {
        return this.entries.has(chatId);
    }

    getEntry(chatId: string): ChatEntry | undefined {
        const e = this.entries.get(chatId);
        return e ? { ...e } : undefined;
    }

    setTitle(chatId: string, title: string): void {
        const entry = this.entries.get(chatId);
        if (entry) entry.title = title;
    }

    // ── Unread ──

    markUnread(chatId: string): void {
        if (this.entries.has(chatId) && chatId !== PENDING_CHAT_ID) this.unread.add(chatId);
    }

    /** Returns true if the chat was unread. */
    clearUnread(chatId: string): boolean {
        return this.unread.delete(chatId);
    }

    isUnread(chatId: string): boolean {
        return this.unread.has(chatId);
    }

    // ── Pending deletion (undo window) ──

    hide(chatId: string): void {
        if (this.entries.has(chatId)) this.hidden.add(chatId);
        if (this._selectedChatId === chatId) this._selectedChatId = null;
    }

    unhide(chatId: string): void {
        this.hidden.delete(chatId);
    }

    isHidden(chatId: string): boolean {
        return this.hidden.has(chatId);
    }

    /**
     * The server went away (workspace put to sleep / stopped / crashed):
     * nothing in this workspace can still be running or waiting for an
     * approval. Returns what was interrupted so the caller can settle the
     * transcripts too.
     */
    resetRuntimeState(): {
        busyChatIds: string[];
        /** `parentChatId` is set for a subagent's call (`chatId` = the subagent's chat). */
        pendingToolCalls: Array<{ chatId: string; toolCallId: string; parentChatId?: string }>;
    } {
        const busyChatIds: string[] = [];
        for (const entry of this.entries.values()) {
            if (isBusyStatus(entry.status) || this.hasPendingApproval(entry.id)) busyChatIds.push(entry.id);
            entry.status = 'idle';
        }
        const pendingToolCalls = Array.from(this.pendingApprovals.values())
            .flatMap((calls) => Array.from(calls, ([toolCallId, chatId]) => {
                const parentChatId = this.subagentParents.get(chatId);
                return { chatId, toolCallId, ...(parentChatId ? { parentChatId } : {}) };
            }));
        this.pendingApprovals.clear();
        return { busyChatIds, pendingToolCalls };
    }

    /**
     * The server went away: whatever it says next about this workspace's
     * chats is authoritative — like cache-seeded entries, current ones are
     * replaced by its next chat list and dropped when it no longer lists
     * them (deleted or renamed from another ECA client meanwhile).
     */
    markEntriesStale(): void {
        for (const id of this.entries.keys()) {
            if (id !== PENDING_CHAT_ID) this.cachedIds.add(id);
        }
    }

    /** The latest cached content of a tool call (e.g. its `toolCallRun`), if any. */
    findToolCallContent(chatId: string, toolCallId: string): Record<string, unknown> | undefined {
        const events = this.contentEvents.get(chatId) ?? [];
        for (let i = events.length - 1; i >= 0; i--) {
            const content = events[i].content as Record<string, unknown> | undefined;
            if (content && content.id === toolCallId && typeof content.type === 'string' && content.type.startsWith('toolCall')) {
                return content;
            }
        }
        return undefined;
    }

    /** True while any chat is generating or waiting for an approval. */
    hasBusyChats(): boolean {
        if (this.pendingApprovals.size > 0) return true;
        for (const entry of this.entries.values()) {
            if (isBusyStatus(entry.status)) return true;
        }
        return false;
    }

    /**
     * Whether this chat has been "opened" in the current client run — i.e. we
     * have a cached `chat/opened` payload so its content events should already
     * be in memory (or will arrive as the stream progresses). Used to decide
     * whether a sidebar click needs to trigger `chat/open` on the server to
     * hydrate the chat's content.
     */
    hasBeenOpened(chatId: string): boolean {
        return this.payloads.has(chatId);
    }

    updateStatus(chatId: string, status: string): void {
        const entry = this.entries.get(chatId);
        if (entry) {
            entry.status = status;
        }
    }

    removeEntry(chatId: string): void {
        this.entries.delete(chatId);
        this.payloads.delete(chatId);
        this.contentEvents.delete(chatId);
        this.historyMeta.delete(chatId);
        this.pendingApprovals.delete(chatId);
        this.unread.delete(chatId);
        this.hidden.delete(chatId);
        this.cachedIds.delete(chatId);
        if (this._selectedChatId === chatId) {
            this._selectedChatId = null;
        }
    }

    // ── Pending tool-call approvals (sidebar "waiting-approval" signal) ──

    /**
     * Record that a specific tool call in this chat is blocked on the user
     * granting manual approval. The sidebar overlay this as a 'waiting-
     * approval' status (orange) in `getChatListUpdate`.
     */
    markToolCallWaitingApproval(chatId: string, toolCallId: string): void {
        const owner = this.ownerOf(chatId);
        // A subagent whose parent we don't know: nothing to badge.
        if (this.subagentChatIds.has(owner)) return;
        let calls = this.pendingApprovals.get(owner);
        if (!calls) {
            calls = new Map<string, string>();
            this.pendingApprovals.set(owner, calls);
        }
        calls.set(toolCallId, chatId);
    }

    /**
     * Clear a previously-recorded pending approval for this tool call.
     * Called when the tool transitions to running / rejected / called.
     * Deletes the owner's entry from the map once it empties so
     * `hasPendingApproval` returns false without further checks.
     */
    markToolCallNotWaitingApproval(chatId: string, toolCallId: string): void {
        const owner = this.ownerOf(chatId);
        const calls = this.pendingApprovals.get(owner);
        if (!calls) return;
        calls.delete(toolCallId);
        if (calls.size === 0) {
            this.pendingApprovals.delete(owner);
        }
    }

    /**
     * True when the given chat has at least one tool call awaiting
     * approval — its own, or one of the subagents it started.
     */
    hasPendingApproval(chatId: string): boolean {
        const calls = this.pendingApprovals.get(chatId);
        return !!calls && calls.size > 0;
    }

    // ── Pending "New Chat" placeholder ──

    /** Add a placeholder entry that appears in the sidebar as "New Chat" and select it. */
    addPendingNewChat(): void {
        this.entries.set(PENDING_CHAT_ID, {
            id: PENDING_CHAT_ID,
            title: 'New Chat',
            status: 'idle',
            workspaceFolderName: this.workspaceFolderName,
        });
        this._selectedChatId = PENDING_CHAT_ID;
    }

    /** Remove the pending placeholder. Returns true if one was present. */
    removePendingChat(): boolean {
        const had = this.entries.has(PENDING_CHAT_ID);
        if (had) {
            this.entries.delete(PENDING_CHAT_ID);
            if (this._selectedChatId === PENDING_CHAT_ID) {
                this._selectedChatId = null;
            }
        }
        return had;
    }

    hasPendingChat(): boolean {
        return this.entries.has(PENDING_CHAT_ID);
    }

    // ── Payload cache (for rehydration) ──

    cachePayload(chatId: string, payload: ChatOpenedParams): void {
        this.payloads.set(chatId, payload);
    }

    // ── Content event cache (for rehydration) ──

    pushContentEvent(chatId: string, event: ChatContentReceivedParams): void {
        const events = this.contentEvents.get(chatId) || [];
        const content = event.content as { type?: string; afterContentId?: unknown } | undefined;
        if (content?.type === 'flag' && typeof content.afterContentId === 'string') {
            // A flag added to the history (incrementalUpdates): it goes
            // right after its message — or nowhere, when that message is
            // older than what is cached (the webview skips it too).
            const at = lastIndexOfMessage(events, content.afterContentId);
            if (at >= 0) events.splice(at + 1, 0, event);
        } else {
            events.push(event);
        }
        this.contentEvents.set(chatId, events);
    }

    clearContentEvents(chatId: string): void {
        this.contentEvents.delete(chatId);
        // A cleared chat starts over: what comes next is all of it, or
        // tells its own history (a chat/open answer, chat/opened).
        this.historyMeta.delete(chatId);
    }

    /**
     * `chat/truncated`: drop the message `contentId` and everything after
     * it, or everything after the message `afterContentId`. A message not
     * cached is older than all that is (the cache is the newest part of
     * the chat), so then nothing cached stays.
     */
    truncateContentEvents(params: ChatTruncatedParams): void {
        const events = this.contentEvents.get(params.chatId);
        if (!events) return;
        const id = params.afterContentId ?? params.contentId;
        if (!id) return;
        const at = events.findIndex((e) => (e.content as { contentId?: unknown } | undefined)?.contentId === id);
        const keep = at < 0 ? 0 : params.afterContentId ? at + 1 : at;
        this.contentEvents.set(params.chatId, events.slice(0, keep));
        // None of the messages it was opened with is left.
        const meta = this.historyMeta.get(params.chatId);
        if (meta && keep === 0) this.historyMeta.set(params.chatId, { ...meta, returned: 0 });
    }

    // ── History paging ──

    setHistoryMeta(chatId: string, meta: ChatHistoryMeta | undefined): void {
        if (meta) this.historyMeta.set(chatId, meta);
        else this.historyMeta.delete(chatId);
    }

    getHistoryMeta(chatId: string): ChatHistoryMeta | undefined {
        return this.historyMeta.get(chatId);
    }

    // ── Sidebar list data ──

    getChatListUpdate() {
        // Overlay the 'waiting-approval' status on entries that have at
        // least one tool call blocked on manual approval. This is computed
        // on read (rather than stored on the entry) so the source of truth
        // stays the pendingApprovals map — the moment the last tool call
        // clears, the sidebar reverts to whatever server status was last
        // broadcast (e.g. 'generating' while the model keeps working).
        const entries: ChatEntry[] = Array.from(this.entries.values())
            .reverse()
            .filter(entry => !this.hidden.has(entry.id))
            .map(entry => ({
                ...entry,
                ...(this.hasPendingApproval(entry.id) ? { status: 'waiting-approval' } : {}),
                ...(this.workspaceId !== undefined ? { workspaceId: this.workspaceId } : {}),
                ...(this.unread.has(entry.id) ? { unread: true } : {}),
            }));
        return {
            entries,
            selectedId: this._selectedChatId,
            activeWorkspaceFolderName: this.workspaceFolderName,
        };
    }

    // ── Rehydration ──

    /**
     * Replays the chats cached here into a (re)loaded webview the way the
     * server's `chat/open` does: `chat/cleared` (messages) for each
     * top-level chat, the `chat/opened` payloads, then each chat's
     * content events in one batch, subagents' last since they land in
     * their parent's tool call. Clearing first makes a replay idempotent:
     * the webview appends what it receives, so a second replay into the
     * same page used to duplicate every transcript.
     */
    replayChats(sendToRenderer: (type: string, data: unknown) => void): void {
        const topLevel = new Set<string>();
        for (const chatId of [...this.payloads.keys(), ...this.contentEvents.keys()]) {
            if (!this.subagentChatIds.has(chatId)) topLevel.add(chatId);
        }
        for (const chatId of topLevel) {
            sendToRenderer('chat/cleared', { chatId, messages: true });
        }

        for (const [, payload] of this.payloads) {
            sendToRenderer('chat/opened', payload);
        }

        const subagentBatches: ChatContentReceivedParams[][] = [];
        for (const [chatId, events] of this.contentEvents) {
            if (events.length === 0) continue;
            if (this.subagentChatIds.has(chatId)) subagentBatches.push(events);
            else sendToRenderer('chat/batchContentReceived', events);
        }
        for (const events of subagentBatches) {
            sendToRenderer('chat/batchContentReceived', events);
        }
        // Chats opened with their newest messages only: the rest is paged.
        for (const chatId of topLevel) {
            const meta = this.historyMeta.get(chatId);
            if (meta) sendToRenderer('chat/historyMeta', { chatId, meta });
        }
    }

    /**
     * Replays cached state into the renderer after a reload: the
     * workspace folders, the chats (`replayChats`) and the selection.
     */
    rehydrate(sendToRenderer: (type: string, data: unknown) => void, workspaceFolders: WorkspaceFolder[]): void {
        sendToRenderer('server/setWorkspaceFolders', workspaceFolders);
        this.replayChats(sendToRenderer);
        if (this._selectedChatId && this.payloads.has(this._selectedChatId)) {
            sendToRenderer('chat/selectChat', this._selectedChatId);
        }
    }
}
