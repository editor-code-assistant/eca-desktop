// ============================================================
// Bridge — thin orchestrator wiring IPC, router, and chat state
// ============================================================

import type { BrowserWindow, IpcMainEvent} from 'electron';
import { ipcMain, shell } from 'electron';
import { fileURLToPath } from 'url';
import type { MessageConnection } from 'vscode-jsonrpc/node';
import { EcaServerStatus } from './server';
import type { ChatState} from './chat-state';
import { PENDING_CHAT_ID, isBusyStatus } from './chat-state';
import type { ChatCache } from './chat-cache';
import type { ChatMetaStore } from './chat-meta-store';
import { getLogStore } from './log-store';
import type { RouteContext } from './router';
import { dispatch, dispatchLocal } from './router';
import type { IpcMessage, ToolServerUpdatedParams, ChatEntry, ChatContentReceivedParams, AskQuestionResult } from './protocol';
import * as rpc from './rpc';
import type { SessionManager, Session } from './session-manager';
import { CONTENT_BATCH_MS, CONTENT_BATCH_MAX_EVENTS, HISTORY_PAGE_SIZE } from './constants';
import { dispatchFileRoute } from './file-links';
import type { Preferences } from './preferences-store';

/** Optional stores the bridge keeps in sync (absent in unit tests). */
export interface BridgeDeps {
    /** Desktop-only chat metadata (pinned / archived / ops pending while asleep). */
    chatMeta?: ChatMetaStore;
    /** Last known chat list per workspace, so sleeping workspaces list chats. */
    chatCache?: ChatCache;
    /** The app preferences (how files named in the chat open). */
    preferences?: () => Preferences;
}

// Webview messages that must not wake a sleeping workspace on their own:
// the queries are incidental (typing `@` or `/`, panels mounting) and get
// an empty answer right away; picker changes are queued and replayed when
// the workspace wakes for a real reason (a prompt, opening a chat…).
const EMPTY_ANSWER_WHILE_ASLEEP: Record<string, (requestId: unknown) => unknown> = {
    'chat/queryContext': (requestId) => ({ contexts: [], requestId }),
    'chat/queryCommands': (requestId) => ({ commands: [], requestId }),
    'chat/queryFiles': (requestId) => ({ files: [], requestId }),
    'jobs/list': (requestId) => ({ jobs: [], requestId }),
};
const QUEUE_WITHOUT_WAKING = new Set(['chat/selectedModelChanged', 'chat/selectedAgentChanged']);

/** A provider as the sidebar footer shows it. */
export interface ProviderSummaryItem {
    id: string;
    label: string;
    /** ProviderAuth status: authenticated | expiring | expired | unauthenticated | local | not-running. */
    status: string;
}

export interface ProviderSummary {
    providers: ProviderSummaryItem[];
    /** Default model (`provider/model`) of the active workspace, when known. */
    defaultModel: string | null;
}

// Track MCP server, config and providers state per session. Cleaned up
// in `dropSessionCaches` when a session is removed, so long-running
// users aren't bleeding one entry per closed workspace forever.
//
// `configCache` stores the cumulative GLOBAL (unscoped) session config —
// merged across successive `config/updated` notifications so partial
// updates (e.g. a single `chat.selectModel` change) don't clobber the
// `chat.models` / `chat.agents` / `chat.variants` arrays that arrived
// in earlier full updates. Per-chat scoped updates (those with a
// top-level `chatId`) are stored separately in `perChatConfigCache`
// and replayed after `chatState.rehydrate` on `webview/ready`.
const mcpServers = new Map<string, Record<string, ToolServerUpdatedParams>>();
const configCache = new Map<string, unknown>();
const perChatConfigCache = new Map<string, Map<string, unknown>>();
const providersCache = new Map<string, unknown>();
// Last `jobs/updated` per session (background jobs the agent started).
const jobsCache = new Map<string, { jobs?: Array<{ status?: unknown }> }>();

export function dropSessionCaches(sessionId: string): void {
    mcpServers.delete(sessionId);
    configCache.delete(sessionId);
    perChatConfigCache.delete(sessionId);
    providersCache.delete(sessionId);
    jobsCache.delete(sessionId);
}

/** Whether a session's server reported background jobs still running. */
function hasRunningJobs(sessionId: string): boolean {
    return jobsCache.get(sessionId)?.jobs?.some((j) => j?.status === 'running') ?? false;
}

/**
 * Verify an incoming IPC message originated from the main window's
 * `webContents`. This is a WebContents-level check — it compares
 * `event.sender.id` against `mainWindow.webContents.id`, so any frame
 * (top or sub) hosted by the main window will pass. In the current
 * architecture no sub-frames are ever loaded, and the combination of
 * `sandbox: true` + `contextIsolation: true` + `webSecurity: true` +
 * our strict CSP means a rogue cross-origin iframe could not inherit
 * the preload API even if one were injected. So this is a pragmatic
 * first line of defense, not a top-frame guarantee.
 *
 * TODO(post-launch): strengthen to
 *   `event.senderFrame === event.sender.mainFrame`
 * once we've verified Electron 33+ `WebFrameMain` semantics. See the
 * code-review H-2 finding for the rationale.
 */
/**
 * Sent as `editor/capabilities` on `webview/ready`: the window records the
 * microphone for dictation itself, and saves the chat's images to files
 * (`editor/saveImage`).
 */
export const DESKTOP_CAPABILITIES = { dictation: { recorder: 'webview' }, saveImage: true } as const;

function isTrustedSender(event: IpcMainEvent, mainWindow: BrowserWindow): boolean {
    if (mainWindow.isDestroyed()) return false;
    const senderId = event.sender.id;
    const mainId = mainWindow.webContents.id;
    return senderId === mainId;
}

export function createBridge(
    mainWindow: BrowserWindow,
    sessionManager: SessionManager,
    deps: BridgeDeps = {},
) {
    const { chatMeta, chatCache, preferences } = deps;

    // Connections whose `chat/list` has been merged into the sidebar —
    // keyed by connection so an auto-restarted server (new connection)
    // reloads its list once it is Running again.
    const loadedConnections = new WeakSet<MessageConnection>();
    // Sessions whose chat list came from a live server at least once
    // this run: only those may overwrite their on-disk cache.
    const liveLoaded = new Set<string>();
    // Cold chats selected while their workspace's server wasn't up yet;
    // opened (`chat/open`) as soon as it is.
    const pendingOpens = new Map<string, string>();
    // Deletions inside their undo window: chatId → timer.
    const pendingDeletes = new Map<string, NodeJS.Timeout>();

    // ── Provider summary (sidebar footer) ──
    //
    // "GitHub Copilot +2 more · Default model …": the providers of the
    // active workspace's server (from `providers/list`, kept current by
    // `providers/updated`) and its default model. The last summary sticks
    // while the active workspace sleeps — providers come from the global
    // config, so they rarely differ between workspaces.
    const providersBySession = new Map<string, Map<string, ProviderSummaryItem>>();
    const providersLoaded = new WeakSet<MessageConnection>();
    // Last server status per session, to tell a crash (Running → Failed)
    // from a failed start (notifications.ts).
    const lastServerStatus = new Map<string, EcaServerStatus>();
    let lastProviderSummary: ProviderSummary | null = null;

    function sendProviderSummary(force = false): void {
        const active = getActiveSession();
        const providers = active ? providersBySession.get(active.id) : undefined;
        if (active && providers) {
            const config = configCache.get(active.id) as { chat?: { selectModel?: unknown } } | undefined;
            const selectModel = config?.chat?.selectModel;
            const summary: ProviderSummary = {
                providers: Array.from(providers.values()),
                defaultModel: typeof selectModel === 'string' ? selectModel : null,
            };
            if (!force && JSON.stringify(summary) === JSON.stringify(lastProviderSummary)) return;
            lastProviderSummary = summary;
        }
        if (lastProviderSummary && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('provider-summary', lastProviderSummary);
        }
    }

    function toSummaryItem(p: unknown): ProviderSummaryItem | null {
        const status = p as { id?: unknown; label?: unknown; auth?: { status?: unknown } } | null;
        if (!status || typeof status.id !== 'string') return null;
        return {
            id: status.id,
            label: typeof status.label === 'string' && status.label ? status.label : status.id,
            status: typeof status.auth?.status === 'string' ? status.auth.status : 'unauthenticated',
        };
    }

    async function refreshProviders(session: Session): Promise<void> {
        const conn = session.ecaServer.connection;
        if (!conn || providersLoaded.has(conn)) return;
        providersLoaded.add(conn);
        try {
            const result = await conn.sendRequest(rpc.providersList, {}) as { providers?: unknown[] };
            const map = new Map<string, ProviderSummaryItem>();
            for (const p of result?.providers ?? []) {
                const item = toSummaryItem(p);
                if (item) map.set(item.id, item);
            }
            providersBySession.set(session.id, map);
            sendProviderSummary();
        } catch (err) {
            console.warn('[Bridge] providers/list failed (sidebar footer not updated):', err);
        }
    }

    // Evict session-scoped caches when a session is torn down. Without
    // this, long-running users bleed one { mcpServers, configCache,
    // providersCache } entry per closed workspace forever. See audit
    // finding "bridge module-level Maps never evicted".
    sessionManager.on('session-removed', (sessionId: string) => {
        dropSessionCaches(sessionId);
        liveLoaded.delete(sessionId);
        pendingOpens.delete(sessionId);
        providersBySession.delete(sessionId);
        lastServerStatus.delete(sessionId);
    });

    /**
     * Ask the workspace controller to start a workspace's server: a
     * sleeping one, one being put to sleep right now (it starts again
     * once stopped), or a failed one with no automatic restart pending.
     */
    function requestWake(session: Session): void {
        const server = session.ecaServer;
        if (server.status === EcaServerStatus.Stopped
            || server.isStopping
            || (server.status === EcaServerStatus.Failed && !server.hasPendingRestart)) {
            sessionManager.emit('wake-requested', session.id);
        }
    }

    /** A server that can take chat requests now (not starting, not shutting down). */
    function isServing(session: Session): boolean {
        const server = session.ecaServer;
        return !!server.connection
            && (server.status === EcaServerStatus.Running || server.status === EcaServerStatus.Initializing)
            && !server.isStopping;
    }

    /** Note user activity in a workspace (auto-sleep, "recent" order, persistence). */
    function noteActivity(session: Session): void {
        session.lastActive = Date.now();
        sessionManager.emit('activity', session.id);
    }

    // ── Pending askQuestion requests ──

    let nextAskQuestionId = 1;
    const pendingQuestions = new Map<string, {
        resolve: (result: AskQuestionResult) => void;
    }>();

    // ── Helpers: resolve active session ──

    function getActiveSession(): Session | undefined {
        return sessionManager.getActiveSession();
    }

    function getActiveChatState(): ChatState | undefined {
        return getActiveSession()?.chatState;
    }

    /** A session's workspace folder as a filesystem path (none when its URI isn't a file one). */
    function workspaceRoots(session: Session): string[] {
        try {
            return [fileURLToPath(session.workspaceFolder.uri)];
        } catch {
            return [];
        }
    }

    // ── Helper: send to renderer ──

    function rawSendToRenderer(type: string, data: unknown): void {
        if (!mainWindow.isDestroyed()) {
            mainWindow.webContents.send('server-message', { type, data });
        }
    }

    // ── Content-event coalescing (issue #11) ──
    //
    // High-frequency `chat/contentReceived` notifications are buffered
    // and flushed as a single `chat/batchContentReceived` — a message
    // the webview already consumes with one Redux dispatch / one React
    // render (it powers rehydration). This keeps the renderer's main
    // thread responsive during fast streaming so user input (e.g. the
    // Stop button) is processed promptly instead of queueing behind
    // one render per streamed token.
    //
    // Ordering: every non-content send flushes the buffer first, so a
    // `chat/statusChanged`, `chat/askQuestion`, etc. can never overtake
    // content that arrived before it. Order within the buffer is
    // arrival order, and the webview's batch reducer applies events
    // sequentially — identical semantics to per-event delivery.
    let pendingContentEvents: ChatContentReceivedParams[] = [];
    let contentFlushTimer: NodeJS.Timeout | null = null;

    function flushContentEvents(): void {
        if (contentFlushTimer) {
            clearTimeout(contentFlushTimer);
            contentFlushTimer = null;
        }
        if (pendingContentEvents.length === 0) return;
        const batch = pendingContentEvents;
        pendingContentEvents = [];
        rawSendToRenderer('chat/batchContentReceived', batch);
    }

    // Rehydration replays the FULL `chatState.contentEvents` cache, and
    // every buffered event has already been pushed to that cache by the
    // `chat/contentReceived` notification handler. Flushing the buffer
    // into a page that is about to be rehydrated would apply those
    // events twice (in the replay, then again as a live batch), so a
    // reload (`did-finish-load`) and `webview/ready` discard it instead.
    function discardPendingContentEvents(): void {
        if (contentFlushTimer) {
            clearTimeout(contentFlushTimer);
            contentFlushTimer = null;
        }
        pendingContentEvents = [];
    }

    function sendToRenderer(type: string, data: unknown): void {
        if (type === 'chat/contentReceived') {
            pendingContentEvents.push(data as ChatContentReceivedParams);
            if (pendingContentEvents.length >= CONTENT_BATCH_MAX_EVENTS) {
                flushContentEvents();
            } else if (!contentFlushTimer) {
                contentFlushTimer = setTimeout(flushContentEvents, CONTENT_BATCH_MS);
            }
            return;
        }
        flushContentEvents();
        rawSendToRenderer(type, data);
    }

    /** Overlay desktop-only metadata (pins, archive, pending rename) on an entry. */
    function withMeta(entry: ChatEntry): ChatEntry {
        if (!chatMeta) return entry;
        const meta = chatMeta.get(entry.id);
        return {
            ...entry,
            ...(meta.pendingTitle ? { title: meta.pendingTitle } : {}),
            ...(meta.pinned ? { pinned: true } : {}),
            ...(meta.archived ? { archived: true } : {}),
        };
    }

    function sendChatListUpdate(): void {
        if (!mainWindow.isDestroyed()) {
            const allEntries: ChatEntry[] = [];
            for (const session of sessionManager.getAllSessions()) {
                const update = session.chatState.getChatListUpdate();
                allEntries.push(...update.entries.map(withMeta));
                if (liveLoaded.has(session.id)) scheduleCacheUpdate(session);
            }
            const activeChatState = getActiveChatState();
            mainWindow.webContents.send('chat-list-update', {
                entries: allEntries,
                selectedId: activeChatState?.selectedChatId ?? null,
                activeWorkspaceFolderName: getActiveSession()?.workspaceFolder.name ?? null,
                activeWorkspaceId: sessionManager.activeSessionId ?? null,
            });
        }
    }

    // ── Chat cache upkeep (debounced) ──

    const cacheDirty = new Set<string>();
    let cacheTimer: NodeJS.Timeout | null = null;

    function scheduleCacheUpdate(session: Session): void {
        if (!chatCache) return;
        cacheDirty.add(session.id);
        if (cacheTimer) return;
        cacheTimer = setTimeout(flushChatCache, 500);
        cacheTimer.unref?.();
    }

    /** Hand the pending chat-list changes to the cache now (also before quitting). */
    function flushChatCache(): void {
        if (cacheTimer) {
            clearTimeout(cacheTimer);
            cacheTimer = null;
        }
        if (!chatCache) return;
        for (const id of cacheDirty) {
            const s = sessionManager.getSession(id);
            if (s) chatCache.set(s.workspaceFolder.uri, s.chatState.getCacheableChats());
        }
        cacheDirty.clear();
    }

    // Startup progress ticks (download phases, init tasks) can arrive in
    // bursts; coalesce them into at most a few sidebar updates per second.
    let workspaceListTimer: NodeJS.Timeout | null = null;

    function sendWorkspaceListUpdate(): void {
        if (workspaceListTimer) {
            clearTimeout(workspaceListTimer);
            workspaceListTimer = null;
        }
        if (!mainWindow.isDestroyed()) {
            mainWindow.webContents.send('workspace-list-update', sessionManager.getWorkspaceInfoList());
        }
    }

    function scheduleWorkspaceListUpdate(): void {
        if (workspaceListTimer) return;
        workspaceListTimer = setTimeout(sendWorkspaceListUpdate, 150);
    }

    /** The workspaces (or their selection / status) changed: refresh the sidebar. */
    function sendSessionListUpdate(): void {
        sendWorkspaceListUpdate();
    }

    // ── Rehydration on reload ──

    mainWindow.webContents.on('did-finish-load', () => {
        // The page was just (re)loaded — anything still buffered will be
        // replayed from the rehydration cache on `webview/ready`; see
        // discardPendingContentEvents.
        discardPendingContentEvents();
        const activeSession = getActiveSession();
        if (activeSession) {
            sendToRenderer('server/statusChanged', activeSession.ecaServer.status);

            const sessionMcpData = mcpServers.get(activeSession.id);
            if (sessionMcpData) {
                sendToRenderer('tool/serversUpdated', Object.values(sessionMcpData));
            }

            // Replay config and providers so the webview knows about models, etc.
            const cachedConfig = configCache.get(activeSession.id);
            if (cachedConfig) {
                sendToRenderer('config/updated', cachedConfig);
            }

            const cachedProviders = providersCache.get(activeSession.id);
            if (cachedProviders) {
                sendToRenderer('providers/updated', cachedProviders);
            }
        }

        // The chats are replayed on `webview/ready`, once the webview
        // listens (handleWebviewReady). Replaying them here as well
        // doubled every transcript whenever these messages made it in time.

        sendChatListUpdate();
        sendSessionListUpdate();
        sendProviderSummary(true);
    });

    // ── Server lifecycle → Renderer ──

    /**
     * The workspace's server stopped (put to sleep, restarted) or crashed
     * mid-turn: the webview keeps the transcripts (it no longer resets on a
     * stopped server), so end what can't finish anymore — pending
     * approvals become rejected, turns in progress finish. Also cached, so
     * a reload replays the same settled state.
     */
    function settleInterruptedChats(session: Session): void {
        const { busyChatIds, pendingToolCalls } = session.chatState.resetRuntimeState();
        const emit = (params: ChatContentReceivedParams): void => {
            session.chatState.pushContentEvent(params.chatId, params);
            sendToRenderer('chat/contentReceived', params);
        };
        for (const { chatId, toolCallId, parentChatId } of pendingToolCalls) {
            const call = session.chatState.findToolCallContent(chatId, toolCallId) ?? {};
            emit({
                chatId,
                // A subagent's call: routed into its parent's transcript.
                ...(parentChatId ? { parentChatId } : {}),
                role: 'assistant',
                content: { ...call, type: 'toolCallRejected', id: toolCallId },
            });
        }
        for (const chatId of busyChatIds) {
            emit({ chatId, role: 'system', content: { type: 'progress', state: 'finished' } });
        }
    }

    function handleStatusChange(session: Session, status: EcaServerStatus): void {
        const previous = lastServerStatus.get(session.id);
        lastServerStatus.set(session.id, status);
        if (status === EcaServerStatus.Failed && previous === EcaServerStatus.Running) {
            sessionManager.emit('server-crashed', { sessionId: session.id, error: session.ecaServer.lastError });
        }
        const isActive = session.id === sessionManager.activeSessionId;
        // Only send status if this is the active session
        if (isActive) {
            sendToRenderer('server/statusChanged', status);
        }
        if (status === EcaServerStatus.Stopped || status === EcaServerStatus.Failed) {
            // No server: nothing in this workspace can still be running
            // or waiting for an approval, and its background jobs died
            // with it.
            settleInterruptedChats(session);
            // Chats may be deleted or renamed from other ECA clients while
            // it's down: its next chat list is authoritative.
            session.chatState.markEntriesStale();
            if (jobsCache.delete(session.id) && isActive) {
                sendToRenderer('jobs/updated', { jobs: [] });
            }
            sendChatListUpdate();
        }
        sendSessionListUpdate();
        if (status === EcaServerStatus.Running) {
            // Replay messages that arrived while the server was starting
            // (e.g. a providers/list from an early-opened Settings tab).
            void flushNotReadyQueue(session.id);
            // After an auto-restart the new server's chat list hasn't been
            // merged yet (no-op when wake already loaded it).
            void loadSessionChats(session);
            void refreshProviders(session);
        }
    }

    /**
     * Wire a session's server callbacks to the UI. Call once, before the
     * server first starts, so even the very first `Starting` status and
     * the download/initialization progress reach the sidebar.
     */
    function attachSession(session: Session): void {
        session.ecaServer.onStatusChanged = (status) => handleStatusChange(session, status);
        session.ecaServer.onProgress = () => scheduleWorkspaceListUpdate();
        // Register JSON-RPC notification handlers the moment the connection
        // is live — BEFORE `initialize` is sent. The ECA server emits
        // `$/progress` (plus a burst of `config/updated`,
        // `tool/serverUpdated`, `providers/updated`, …) from inside its
        // `initialized` handler; vscode-jsonrpc drops notifications with no
        // handler at the time of arrival. See EcaServer.onConnectionReady.
        session.ecaServer.onConnectionReady = () => registerServerNotifications(session);
    }

    // ── Server → Renderer (JSON-RPC notifications) ──

    function registerServerNotifications(session: Session): void {
        const conn = session.ecaServer.connection;
        if (!conn) return;

        const sessionMcpServers: Record<string, ToolServerUpdatedParams> = {};
        mcpServers.set(session.id, sessionMcpServers);

        session.ecaServer.onStatusChanged = (status: EcaServerStatus) => handleStatusChange(session, status);

        conn.onNotification(rpc.chatContentReceived, (params) => {
            // A content event that carries parentChatId can only belong to a
            // subagent — flag it up front so the sidebar never sees it, even
            // if the chat/opened that would normally flag it is late (e.g.
            // during a chat/open replay).
            if (params.parentChatId) {
                session.chatState.markAsSubagent(params.chatId, params.parentChatId);
            }

            session.chatState.pushContentEvent(params.chatId, params);

            // Update sidebar title when metadata arrives. addOrUpdateEntry is
            // a no-op for subagents, so we don't need an explicit guard here.
            const content = (params as Record<string, unknown>).content as
                | { type?: string; title?: string; id?: string; manualApproval?: boolean }
                | undefined;
            if (content?.type === 'metadata' && content.title) {
                session.chatState.addOrUpdateEntry(params.chatId, {
                    title: content.title,
                });
                sendChatListUpdate();
            }

            // Track tool-call manual-approval transitions so the sidebar can
            // flip the chat into the orange 'waiting-approval' state.
            //   - `toolCallRun` + manualApproval=true  → blocked on the user
            //   - `toolCallRunning` / `toolCallRejected` / `toolCalled` → unblock
            // Non-manual-approval runs never enter the pending set, so their
            // terminal events are harmless no-ops. Subagents ask on behalf
            // of the top-level chat that started them: their calls count
            // for that chat (badge, notification, auto-sleep).
            if (content?.id) {
                if (content.type === 'toolCallRun' && content.manualApproval) {
                    const chatId = session.chatState.ownerOf(params.chatId);
                    const wasWaiting = session.chatState.hasPendingApproval(chatId);
                    session.chatState.markToolCallWaitingApproval(params.chatId, content.id);
                    sendChatListUpdate();
                    if (!wasWaiting && session.chatState.hasPendingApproval(chatId)
                        && session.chatState.hasEntry(chatId)) {
                        const call = content as { summary?: unknown; name?: unknown };
                        const detail = typeof call.summary === 'string' && call.summary
                            ? call.summary
                            : typeof call.name === 'string' ? call.name : undefined;
                        sessionManager.emit('approval-needed', {
                            sessionId: session.id,
                            chatId,
                            viewing: session.id === sessionManager.activeSessionId
                                && session.chatState.selectedChatId === chatId,
                            ...(detail ? { detail } : {}),
                        });
                    }
                } else if (
                    content.type === 'toolCallRunning' ||
                    content.type === 'toolCallRejected' ||
                    content.type === 'toolCalled'
                ) {
                    session.chatState.markToolCallNotWaitingApproval(params.chatId, content.id);
                    sendChatListUpdate();
                }
            }

            sendToRenderer('chat/contentReceived', params);
        });

        conn.onNotification(rpc.chatCleared, (params) => {
            if (params.messages) {
                session.chatState.clearContentEvents(params.chatId);
            }
            sendToRenderer('chat/cleared', params);
        });

        // A rollback (incrementalUpdates): the transcript loses its end,
        // in place — the webview re-opens the chat when the message isn't
        // loaded there.
        conn.onNotification(rpc.chatTruncated, (params) => {
            if (!params?.chatId) return;
            session.chatState.truncateContentEvents(params);
            sendToRenderer('chat/truncated', params);
        });

        conn.onNotification(rpc.chatDeleted, (params) => {
            forgetChat(session, params.chatId);
        });

        conn.onNotification(rpc.chatOpened, (params) => {
            sendToRenderer('chat/opened', params);
            if (params.chatId) {
                // Track subagent chats so they never appear in the sidebar
                if (params.parentChatId) {
                    session.chatState.markAsSubagent(params.chatId, params.parentChatId);
                }

                session.chatState.cachePayload(params.chatId, params);
                // A chat the server made (a fork, a side question): its
                // newest messages follow, older ones are paged.
                if (params.history) session.chatState.setHistoryMeta(params.chatId, params.history);

                // Only add sidebar entry and change selection for non-subagent chats
                if (!session.chatState.isSubagent(params.chatId)) {
                    // A fork opens in the background: listed, never
                    // selected (the user stays where they are). A side
                    // question isn't even listed (see markAside).
                    const background = session.chatState.isAside(params.chatId)
                        || (!session.chatState.hasEntry(params.chatId) && session.chatState.takeBackgroundOpen());
                    session.chatState.addOrUpdateEntry(params.chatId, {
                        title: params.title ?? 'New Chat',
                        status: params.status ?? 'idle',
                        // Viewing a chat isn't activity: keep the date the
                        // server reported (a brand-new entry defaults to
                        // now). Prompts bump it via chat/statusChanged.
                    });
                    // The user may have moved to another workspace since
                    // (e.g. a queued prompt replayed once this one woke):
                    // never pull them back — the chat just becomes this
                    // workspace's selection if it had none (new chat).
                    const isActive = session.id === sessionManager.activeSessionId;
                    const selected = session.chatState.selectedChatId;
                    if (!background && (isActive || !selected || selected === PENDING_CHAT_ID)) {
                        session.chatState.selectedChatId = params.chatId;
                    }
                    if (isActive && !background) session.chatState.clearUnread(params.chatId);
                    sendChatListUpdate();
                }
            }
        });

        conn.onNotification(rpc.chatStatusChanged, (params) => {
            sendToRenderer('chat/statusChanged', params);
            const previous = session.chatState.getEntry(params.chatId)?.status;
            session.chatState.updateStatus(params.chatId, params.status);
            if (params.status === 'running' && !isBusyStatus(previous)
                && session.chatState.hasEntry(params.chatId)) {
                // A prompt started: that's when a chat was last "touched".
                session.chatState.addOrUpdateEntry(params.chatId, { updatedAt: Date.now() });
            }
            if (params.status === 'idle' && isBusyStatus(previous)) {
                // Finished while the user was looking elsewhere → unread.
                const viewing = session.id === sessionManager.activeSessionId
                    && session.chatState.selectedChatId === params.chatId;
                // A side question is read in its chat's side panel: not
                // unread, no "done" toast.
                if (!session.chatState.isAside(params.chatId)) {
                    if (!viewing) session.chatState.markUnread(params.chatId);
                    sessionManager.emit('chat-finished', { sessionId: session.id, chatId: params.chatId, viewing });
                }
            }
            if (isBusyStatus(params.status)) noteActivity(session);
            sendChatListUpdate();
        });

        conn.onNotification(rpc.toolServerUpdated, (params) => {
            sessionMcpServers[params.name] = params;
            // Only send MCP updates for active session
            if (session.id === sessionManager.activeSessionId) {
                sendToRenderer('tool/serversUpdated', Object.values(sessionMcpServers));
            }
        });

        conn.onNotification(rpc.toolServerRemoved, (params) => {
            // Drop the entry from the session-scoped cache so later
            // rehydrations don't resurrect a server the user removed.
            // `Reflect.deleteProperty` satisfies
            // @typescript-eslint/no-dynamic-delete; the cache object
            // is captured by closure in other handlers so we can't
            // simply rebind it.
            Reflect.deleteProperty(sessionMcpServers, params.name);
            if (session.id === sessionManager.activeSessionId) {
                sendToRenderer('tool/serverRemoved', params);
                // Also re-broadcast the current list so any stale
                // consumers that ignore 'tool/serverRemoved' converge.
                sendToRenderer('tool/serversUpdated', Object.values(sessionMcpServers));
            }
        });

        conn.onNotification(rpc.configUpdated, (params) => {
            // The server emits two flavours of `config/updated`:
            //
            //   (a) unscoped/global — the initial post-`initialize` push
            //       carrying `chat: { models, agents, variants,
            //       selectModel, selectAgent, … }`, plus incremental
            //       global partials (e.g. just `chat.selectModel` on a
            //       session-default change).
            //
            //   (b) per-chat scoped — emitted as the last step of the
            //       `chat/open` cascade (see protocol.ts) and on
            //       `chat/selected*Changed`. These carry a top-level
            //       `chatId` plus only the per-chat fields
            //       (`selectModel` / `selectTrust` / etc.) — they do
            //       NOT include the `models` / `agents` / `variants`
            //       arrays the selectors need.
            //
            // Mixing the two into a single cache (the previous
            // `configCache.set(..., params)`) meant the very first
            // chat selection would clobber the cumulative global cache
            // with a stripped-down per-chat payload, and Ctrl+R would
            // re-send that payload on `webview/ready` — leaving the
            // model / agent / variant selectors empty because the
            // renderer's `setConfig` reducer treats undefined fields
            // as "leave alone".
            const p = params as { chatId?: string; chat?: Record<string, unknown> } & Record<string, unknown>;
            if (p.chatId) {
                let perChat = perChatConfigCache.get(session.id);
                if (!perChat) {
                    perChat = new Map();
                    perChatConfigCache.set(session.id, perChat);
                }
                perChat.set(p.chatId, params);
            } else {
                // Merge (not overwrite) — incremental global updates must
                // preserve fields carried by earlier full updates.
                const existing = (configCache.get(session.id) ?? {}) as Record<string, unknown>;
                const existingChat = (existing.chat as Record<string, unknown> | undefined) ?? {};
                const incomingChat = (p.chat as Record<string, unknown> | undefined) ?? {};
                const merged: Record<string, unknown> = {
                    ...existing,
                    ...p,
                    chat: { ...existingChat, ...incomingChat },
                };
                configCache.set(session.id, merged);
            }
            if (session.id === sessionManager.activeSessionId) {
                sendToRenderer('config/updated', params);
                if (!p.chatId) sendProviderSummary(); // the default model may have changed
            }
        });

        conn.onNotification(rpc.providersUpdated, (params) => {
            providersCache.set(session.id, params);
            if (session.id === sessionManager.activeSessionId) {
                sendToRenderer('providers/updated', params);
            }
            const item = toSummaryItem(params);
            const known = providersBySession.get(session.id);
            if (item && known) {
                known.set(item.id, item);
                if (session.id === sessionManager.activeSessionId) sendProviderSummary();
            }
        });

        conn.onNotification(rpc.jobsUpdated, (params) => {
            jobsCache.set(session.id, params as { jobs?: Array<{ status?: unknown }> });
            // The webview shows the active workspace's jobs only.
            if (session.id === sessionManager.activeSessionId) {
                sendToRenderer('jobs/updated', params);
            }
        });

        // $/progress — server-emitted init-progress notifications. Forwarded
        // only for the active session so the webview's single shared store
        // isn't polluted by background sessions. See ProgressParams in
        // src/main/protocol.ts for the payload shape and the corresponding
        // eca-emacs handler (eca--handle-progress) for the expected
        // "N/M · title" rendering contract.
        //
        // We also hand the params to the EcaServer so it can update its
        // init-task tracker and drive the Initializing → Running
        // transition once every task has reached its matching `finish`.
        // Doing this in the main process (instead of relying on the
        // renderer) keeps the lifecycle state machine co-located with
        // the JSON-RPC connection that owns it and lets the
        // `webview-message` drop-gate correctly reject prompts until
        // init completes — even if the webview is reloading or a
        // $/progress notification lands between IPC boundaries.
        conn.onNotification(rpc.progress, (params) => {
            session.ecaServer.recordInitProgress(params);
            if (session.id === sessionManager.activeSessionId) {
                sendToRenderer('$/progress', params);
            }
        });

        // $/showMessage — something the user should read: config parse
        // errors, unknown config keys, a module that failed to load, API
        // warnings. A toast, from any workspace (notifications.ts).
        conn.onNotification(rpc.showMessage, (params) => {
            if (!params || typeof params.message !== 'string' || !params.message.trim()) return;
            console.log(`[Bridge] ${session.workspaceFolder.name}: server message (${params.type}): ${params.message}`);
            sessionManager.emit('server-message', {
                sessionId: session.id,
                level: params.type,
                message: params.message,
            });
        });

        // ── chat/askQuestion (server → client request) ──

        conn.onRequest(rpc.chatAskQuestion, async (params) => {
            const requestId = `ask-${nextAskQuestionId++}`;
            return new Promise<AskQuestionResult>((resolve) => {
                pendingQuestions.set(requestId, { resolve });
                sendToRenderer('chat/askQuestion', { ...params, requestId });
            });
        });
    }

    // ── Renderer → Server (IPC dispatch) ──

    // Messages that arrive while the session's server is still starting
    // (status != Running) are queued here and replayed — in order,
    // through the same processing path — once the server reports
    // Running (see registerServerNotifications). Dropping them instead
    // used to leave request/response flows hanging: e.g. opening
    // Settings → Providers during startup dropped `providers/list` and
    // the webview waited 30s for a reply that never came. The webview's
    // own webviewSendAndGet timeout bounds the staleness of anything
    // queued for too long.
    const notReadyQueue = new Map<string, IpcMessage[]>();
    const MAX_QUEUED_MESSAGES = 50;
    /** Workspaces told their queue is full, until it's replayed. */
    const queueFullTold = new Set<string>();

    sessionManager.on('session-removed', (sessionId: string) => {
        notReadyQueue.delete(sessionId);
        queueFullTold.delete(sessionId);
    });

    function queueNotReadyMessage(sessionId: string, message: IpcMessage, opts: { dedupe?: boolean } = {}): void {
        let queue = notReadyQueue.get(sessionId) ?? [];
        if (opts.dedupe) {
            // Only the latest picker change per chat matters.
            const chatId = (message.data as { chatId?: unknown } | undefined)?.chatId;
            queue = queue.filter((m) => !(m.type === message.type
                && (m.data as { chatId?: unknown } | undefined)?.chatId === chatId));
        }
        if (queue.length >= MAX_QUEUED_MESSAGES) {
            console.warn('[Bridge] Server not ready and queue full, dropping message:', message.type);
            // Said once per wait (not per dropped message), in a toast.
            if (!queueFullTold.has(sessionId)) {
                queueFullTold.add(sessionId);
                const name = sessionManager.getSession(sessionId)?.workspaceFolder.name ?? 'This workspace';
                if (!mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('workspace-event', { type: 'queue-full', workspaceId: sessionId, name, dropped: message.type });
                }
            }
            return;
        }
        queue.push(message);
        notReadyQueue.set(sessionId, queue);
        console.log('[Bridge] Server not ready, queueing message:', message.type);
    }

    async function flushNotReadyQueue(sessionId: string): Promise<void> {
        queueFullTold.delete(sessionId);
        const queued = notReadyQueue.get(sessionId);
        if (!queued || queued.length === 0) return;
        notReadyQueue.delete(sessionId);
        const session = sessionManager.getSession(sessionId);
        if (!session) return;
        console.log(`[Bridge] Server ready, replaying ${queued.length} queued message(s)`);
        for (const message of queued) {
            // Sequential to preserve order, and to the workspace they were
            // queued for — a new chat's id is unknown to every session, so
            // routing again would send it to whichever one is active now.
            // If the server flapped back to not-Running mid-flush, messages
            // re-queue for the next Running transition (no loop: flush only
            // runs on transition).
            await processWebviewMessage(message, session);
        }
    }

    /**
     * The workspace is being put to sleep: forget what was waiting for its
     * server, except picker changes (the user's choices, applied when it
     * wakes). Messages arriving while it stops are queued again.
     */
    function dropQueuedMessages(sessionId: string): void {
        const kept = (notReadyQueue.get(sessionId) ?? []).filter((m) => QUEUE_WITHOUT_WAKING.has(m.type));
        if (kept.length > 0) notReadyQueue.set(sessionId, kept);
        else notReadyQueue.delete(sessionId);
    }

    ipcMain.on('webview-message', async (event, message: IpcMessage) => {
        // Defense-in-depth: only accept webview-message IPC from our own
        // main window's webContents. Blocks any loaded frame / popup /
        // iframe from impersonating the webview.
        if (!isTrustedSender(event, mainWindow)) {
            console.warn('[Bridge] Rejected webview-message from untrusted sender:', event.sender.id);
            return;
        }

        // Validate payload shape — avoid crashing on malformed IPC that
        // slipped past the preload contract.
        if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
            console.warn('[Bridge] Rejected malformed webview-message payload');
            return;
        }

        await processWebviewMessage(message);
    });

    /**
     * Handle a webview message. `target` pins the session (replay of a
     * queued message); otherwise it's routed by chat, else to the active
     * session.
     */
    async function processWebviewMessage(message: IpcMessage, target?: Session): Promise<void> {
        // ── Logs (handled locally, no server connection required) ──
        //
        // These live before the session/conn check so the Logs tab stays
        // useful even when no session has been created yet — which is
        // precisely the moment users hit download / binary-not-found
        // failures they most want to inspect.
        if (message.type === 'logs/snapshot') {
            sendToRenderer('logs/snapshot', getLogStore().snapshot());
            return;
        }
        if (message.type === 'logs/clear') {
            getLogStore().clear();
            return;
        }
        if (message.type === 'logs/openFolder') {
            const file = getLogStore().logFilePath();
            if (file) {
                // `showItemInFolder` opens the OS file manager with the
                // log file pre-selected, which is friendlier than just
                // revealing the directory.
                shell.showItemInFolder(file);
            }
            return;
        }
        // The global config file and saving images need no server either.
        if (dispatchLocal({ sendToRenderer, mainWindow }, message)) return;

        // Route chat-scoped messages to the session that OWNS the chat,
        // falling back to the active session (covers brand-new chats whose
        // client-minted id no session knows yet, and non-chat messages).
        // With multiple workspaces open, a `chat/promptStop` (or tool
        // approve/reject/steer) for a chat generating in a background
        // session must reach THAT session's server — the active one would
        // silently no-op it since it doesn't know the chatId (issue #11).
        const msgChatId = (message.data as { chatId?: unknown } | undefined)?.chatId;
        const session = target ?? (typeof msgChatId === 'string'
            ? sessionManager.getSessionForChat(msgChatId)
            : undefined) ?? getActiveSession();

        if (!session) {
            console.error('[Bridge] No active session, dropping message:', message.type);
            return;
        }

        // Rehydration only needs local state: serve it whatever the
        // server is doing (asleep, spawning, initializing).
        if (message.type === 'webview/ready') {
            try {
                handleWebviewReady(session);
            } catch (err) {
                console.error('[Bridge] Error handling webview/ready:', err);
            }
            return;
        }

        // The webview's default trust for new chats: nothing to do here —
        // each prompt carries its trust and chats persist theirs through
        // `chat/update`. Must not wake a sleeping workspace.
        if (message.type === 'server/setTrust') return;

        // Files the chat names (links in answers, tool cards): checked,
        // previewed and opened inside the workspace, server or not.
        if (dispatchFileRoute({ sendToRenderer, roots: workspaceRoots(session), preferences: () => preferences?.() }, message)) return;

        const conn = session.ecaServer.connection ?? null;

        if (message.type === 'chat/userPrompt') noteActivity(session);

        // Not ready (sleeping, still spawning / initializing, shutting
        // down, or the connection isn't even up) — queue for replay on the
        // Running transition, waking a sleeping workspace.
        if (!conn || session.ecaServer.status !== EcaServerStatus.Running || session.ecaServer.isStopping) {
            if (handleWhileNotRunning(session, message)) return;
            queueNotReadyMessage(session.id, message);
            requestWake(session);
            return;
        }

        const ctx: RouteContext = {
            conn,
            sendToRenderer,
            mainWindow,
            chatState: session.chatState,
            workspaceFolders: [session.workspaceFolder],
        };

        try {
            // Handle chat/answerQuestion locally — resolve the pending promise
            if (message.type === 'chat/answerQuestion') {
                const { requestId, answer, cancelled } = message.data as {
                    requestId: string;
                    answer: string | null;
                    cancelled: boolean;
                };
                const pending = pendingQuestions.get(requestId);
                if (pending) {
                    pendingQuestions.delete(requestId);
                    pending.resolve({ answer: answer ?? null, cancelled: !!cancelled });
                } else {
                    console.warn('[Bridge] No pending question for requestId:', requestId);
                }
                return;
            }

            await dispatch(ctx, message);

            if (message.type.startsWith('chat/')) {
                sendChatListUpdate();
            }
        } catch (err) {
            console.error(`[Bridge] Error handling ${message.type}:`, err);
        }
    }

    /**
     * Full rehydration on every webview load — covers fresh mount AND
     * Ctrl+R / window.location.reload(). `webview/ready` fires from a
     * React useEffect, so the renderer's `window.addEventListener('message',
     * …)` handlers are guaranteed attached by the time this lands. That's
     * the silent race the `did-finish-load` path is subject to, which is
     * why selectors came back empty after Ctrl+R.
     */
    function handleWebviewReady(session: Session): void {
        // Drop (don't flush) any buffered content events first — they are
        // already in the rehydration cache replayed below, and flushing
        // them here would double-apply them.
        discardPendingContentEvents();
        // What the window can do for the webview: it records the
        // microphone itself for voice dictation (see the permission
        // handler in main.ts), and `audio/transcribe` is routed; it saves
        // the chat's images (`editor/saveImage`, a local route).
        sendToRenderer('editor/capabilities', DESKTOP_CAPABILITIES);
        sendSessionContext(session);
        // The webview holds the opened chats of every workspace (switching
        // to one doesn't open it again): replay the other workspaces'
        // chats too, then the active one's with its folder and selection.
        // Each replay clears what it replays, so a second `webview/ready`
        // in the same page (React StrictMode in dev) duplicates nothing.
        for (const other of sessionManager.getAllSessions()) {
            if (other !== session) other.chatState.replayChats(sendToRenderer);
        }
        session.chatState.rehydrate(sendToRenderer, [session.workspaceFolder]);
        // A chat selected before the webview mounted (e.g. the last chat
        // restored at startup) may still be waiting for its `chat/open`;
        // select it now so the webview shows it the moment its content
        // arrives instead of a blank new chat.
        const selected = session.chatState.selectedChatId;
        if (selected && selected !== PENDING_CHAT_ID && !session.chatState.hasBeenOpened(selected)) {
            sendToRenderer('chat/selectChat', selected);
        }
        // After the chats are open in the webview, replay any per-chat
        // `config/updated` overrides so each chat's selectedModel /
        // selectTrust survives the reload. The applyConfigToChat reducer is
        // a no-op for chats that aren't in the slice yet, so order vs.
        // rehydrate is safe either way — we replay after to minimise
        // wasted work on chats the user never opened.
        const perChatConfigs = perChatConfigCache.get(session.id);
        if (perChatConfigs) {
            for (const config of perChatConfigs.values()) {
                sendToRenderer('config/updated', config);
            }
        }
        sendChatListUpdate();
        sendSessionListUpdate();
        sendProviderSummary(true);
    }

    /**
     * A webview message for a workspace whose server isn't running.
     * Returns true when it was handled here (answered from local state or
     * queued without waking anything); false to queue it and wake.
     */
    function handleWhileNotRunning(session: Session, message: IpcMessage): boolean {
        const data = (message.data ?? {}) as Record<string, unknown>;
        // The sidebar already knows the workspace's chats (live or from the
        // cache): answer the resume picker without starting a server.
        if (message.type === 'chat/list') {
            sendToRenderer('chat/list', { chats: localChatSummaries(session, data.limit), requestId: data.requestId });
            return true;
        }
        const server = session.ecaServer;
        if (server.status !== EcaServerStatus.Stopped && server.status !== EcaServerStatus.Failed
            && !server.isStopping) {
            return false; // starting: queue as usual, it will be Running soon
        }
        const emptyAnswer = EMPTY_ANSWER_WHILE_ASLEEP[message.type];
        if (emptyAnswer) {
            sendToRenderer(message.type, emptyAnswer(data.requestId));
            return true;
        }
        if (QUEUE_WITHOUT_WAKING.has(message.type)) {
            queueNotReadyMessage(session.id, message, { dedupe: true });
            return true;
        }
        return false;
    }

    /** `chat/list`-shaped summaries from the sidebar state (newest first). */
    function localChatSummaries(session: Session, limit: unknown) {
        const chats = session.chatState.getCacheableChats().map((c) => ({
            ...c,
            title: (chatMeta?.get(c.id).pendingTitle) ?? c.title,
            status: session.chatState.getEntry(c.id)?.status ?? 'idle',
            messageCount: c.messageCount ?? 0,
        }));
        return typeof limit === 'number' && limit > 0 ? chats.slice(0, limit) : chats;
    }

    // ── Helpers: send full session context to renderer ──

    function sendSessionContext(session: Session): void {
        sendToRenderer('server/statusChanged', session.ecaServer.status);
        sendToRenderer('server/setWorkspaceFolders', [session.workspaceFolder]);

        const sessionMcpData = mcpServers.get(session.id);
        if (sessionMcpData) {
            sendToRenderer('tool/serversUpdated', Object.values(sessionMcpData));
        }

        const cachedConfig = configCache.get(session.id);
        if (cachedConfig) {
            sendToRenderer('config/updated', cachedConfig);
        }

        const cachedProviders = providersCache.get(session.id);
        if (cachedProviders) {
            sendToRenderer('providers/updated', cachedProviders);
        }

        // Always, so another workspace's jobs never linger in the webview.
        sendToRenderer('jobs/updated', { jobs: jobsCache.get(session.id)?.jobs ?? [] });
    }

    /**
     * Activate `session` and switch its current selection to `chatId`.
     *
     * Mirrors what the `chat-select` IPC handler does for a real (non-pending)
     * chat: makes the session active, marks the chat as selected, replays
     * session-scoped context (workspace, MCP, config, providers), hydrates
     * cold chats via `chat/open`, then notifies the renderer and refreshes
     * the sidebar. Extracted so callers other than the user-driven sidebar
     * click (e.g. auto-selecting a sibling after deletion) get the same
     * end-to-end behavior without duplication.
     */
    function selectChatInSession(session: Session, chatId: string): void {
        const switchedWorkspace = sessionManager.activeSessionId !== session.id;
        sessionManager.activeSessionId = session.id;
        session.chatState.selectedChatId = chatId;
        session.chatState.clearUnread(chatId);
        noteActivity(session);
        sendSessionContext(session);
        if (switchedWorkspace) {
            sendSessionListUpdate();
            sendProviderSummary();
        }

        // Cold chat — loaded from chat/list (or the cache) but never opened
        // in this client run. Ask the server to replay chat/cleared +
        // chat/opened + chat/contentReceived so the existing notification
        // handlers populate the webview — once the server is up, waking a
        // sleeping workspace first.
        if (!session.chatState.hasBeenOpened(chatId)) {
            openChatWhenReady(session, chatId);
        }

        sendToRenderer('chat/selectChat', chatId);
        sendChatListUpdate();
    }

    function openChatWhenReady(session: Session, chatId: string): void {
        const conn = session.ecaServer.connection;
        if (!conn || !isServing(session)) {
            pendingOpens.set(session.id, chatId);
            requestWake(session);
            return;
        }
        pendingOpens.delete(session.id);
        // The newest messages only: older ones are paged in by the webview
        // as the reader scrolls up (servers before paging replay it all).
        conn.sendRequest(rpc.chatOpen, { chatId, limit: HISTORY_PAGE_SIZE })
            .then((result) => {
                if (result?.found && result.meta && conn === session.ecaServer.connection) {
                    session.chatState.setHistoryMeta(chatId, result.meta);
                    sendToRenderer('chat/historyMeta', { chatId, meta: result.meta });
                }
                if (!result?.found && conn === session.ecaServer.connection) {
                    // Deleted from another ECA client meanwhile: drop it
                    // here too instead of showing it as opening forever.
                    console.warn('[Bridge] chat/open reported chat not found:', chatId);
                    const title = session.chatState.getEntry(chatId)?.title;
                    if (!session.chatState.hasEntry(chatId)) return;
                    forgetChat(session, chatId);
                    sessionManager.emit('chat-missing', { sessionId: session.id, chatId, ...(title ? { title } : {}) });
                }
            })
            .catch((err) => {
                console.error('[Bridge] chat/open failed:', err);
            });
    }

    /**
     * Open the chat selected while the server was down, if the user is
     * still on it (that workspace, that chat).
     */
    function flushPendingOpen(session: Session): void {
        const chatId = pendingOpens.get(session.id);
        if (!chatId) return;
        if (session.id !== sessionManager.activeSessionId
            || session.chatState.selectedChatId !== chatId
            || session.chatState.hasBeenOpened(chatId)) {
            pendingOpens.delete(session.id);
            return;
        }
        openChatWhenReady(session, chatId);
    }

    /**
     * A chat is gone on the server (deleted here, from another client, or
     * unknown to it): drop it from the sidebar, its metadata and the
     * webview. When it was the workspace's selection, its neighbour takes
     * over — shown if that workspace is the one on screen.
     */
    function forgetChat(session: Session, chatId: string): void {
        sendToRenderer('chat/deleted', chatId);
        chatMeta?.remove(chatId);
        const undoTimer = pendingDeletes.get(chatId);
        if (undoTimer) {
            clearTimeout(undoTimer);
            pendingDeletes.delete(chatId);
        }
        if (pendingOpens.get(session.id) === chatId) pendingOpens.delete(session.id);

        // Capture the sidebar order *before* removal so the entry taking
        // the deleted slot (the chat below, else the one above) follows.
        const wasSelected = session.chatState.selectedChatId === chatId;
        const before = wasSelected ? visibleChatIds(session) : [];
        const idx = wasSelected ? before.indexOf(chatId) : -1;

        session.chatState.removeEntry(chatId);

        if (wasSelected) {
            const after = visibleChatIds(session);
            const next = after[idx] ?? after[idx - 1] ?? null;
            if (session.id === sessionManager.activeSessionId) {
                // On screen: its neighbour, else a new chat in the same
                // workspace (not whatever chat the webview has left).
                if (next) selectChatInSession(session, next);
                else newChatIn(session);
                return;
            }
            // A background workspace: remember it for when the user comes back.
            if (next) session.chatState.selectedChatId = next;
        }
        sendChatListUpdate();
    }

    /** Switch to a fresh chat in `session` (waking it if needed). */
    function newChatIn(session: Session | undefined): void {
        // Clean up any pending "New Chat" placeholders from all sessions
        for (const s of sessionManager.getAllSessions()) {
            s.chatState.removePendingChat();
        }
        if (session) {
            sessionManager.activeSessionId = session.id;
            session.chatState.addPendingNewChat();
            noteActivity(session);
            sendSessionContext(session);
            requestWake(session);
        }
        sendToRenderer('chat/createNewChat', {});
        sendChatListUpdate();
        sendSessionListUpdate();
        sendProviderSummary();
    }

    /** Visible chat ids of a session in sidebar order (no placeholder, no archived). */
    function visibleChatIds(session: Session): string[] {
        return session.chatState.getChatListUpdate().entries
            .filter((e) => e.id !== PENDING_CHAT_ID && !(chatMeta?.get(e.id).archived))
            .map((e) => e.id);
    }

    /**
     * The selected chat is going away (deleted / delete pending): show its
     * neighbour — the one taking its slot, else the one above — or a new
     * chat when nothing is left.
     */
    function selectNeighbourOf(session: Session, chatId: string, before: string[]): void {
        const idx = before.indexOf(chatId);
        const after = visibleChatIds(session);
        const next = idx >= 0 ? (after[idx] ?? after[idx - 1] ?? null) : (after[0] ?? null);
        if (next) {
            selectChatInSession(session, next);
        } else {
            newChatIn(session);
        }
    }

    /** Hide chats whose deletion is waiting for their workspace's server. */
    function hidePendingDeletes(session: Session): void {
        if (!chatMeta) return;
        for (const chatId of chatMeta.pendingChatIds()) {
            if (chatMeta.get(chatId).pendingDelete && session.chatState.hasEntry(chatId)) {
                session.chatState.hide(chatId);
            }
        }
    }

    async function performDelete(chatId: string): Promise<void> {
        const session = sessionManager.getSessionForChat(chatId);
        const conn = session?.ecaServer.connection;
        if (session && conn && isServing(session)) {
            try {
                // The server confirms with chat/deleted (handled above).
                await conn.sendRequest(rpc.chatDelete, { chatId });
                return;
            } catch (err) {
                console.error('[Bridge] Error deleting chat:', err);
            }
        }
        // No server to tell right now: keep it hidden and delete it the
        // next time its workspace wakes.
        chatMeta?.update(chatId, { pendingDelete: true });
        if (session) {
            session.chatState.hide(chatId);
            sendChatListUpdate();
        }
    }

    async function renameChat(chatId: string, title: string): Promise<void> {
        const session = sessionManager.getSessionForChat(chatId);
        if (!session) return;
        session.chatState.setTitle(chatId, title);
        // Keep an open chat's title in sync right away; the server echoes
        // the same metadata event once it has applied the rename.
        if (session.chatState.hasBeenOpened(chatId)) {
            const metadata = { chatId, role: 'system', content: { type: 'metadata', title } };
            session.chatState.pushContentEvent(chatId, metadata);
            sendToRenderer('chat/contentReceived', metadata);
        }
        sendChatListUpdate();

        const conn = session.ecaServer.connection;
        if (conn && isServing(session)) {
            try {
                await conn.sendRequest(rpc.chatUpdate, { chatId, title });
                if (chatMeta?.get(chatId).pendingTitle) chatMeta.update(chatId, { pendingTitle: undefined });
                return;
            } catch (err) {
                console.warn('[Bridge] chat/update failed; retrying when the workspace restarts:', err);
            }
        }
        chatMeta?.update(chatId, { pendingTitle: title });
        sendChatListUpdate();
    }

    /** Apply renames / deletes made while the workspace was asleep. */
    async function flushPendingChatOps(session: Session, conn: MessageConnection): Promise<void> {
        if (!chatMeta) return;
        let changed = false;
        for (const chatId of chatMeta.pendingChatIds()) {
            if (!session.chatState.hasEntry(chatId)) continue;
            const meta = chatMeta.get(chatId);
            try {
                if (meta.pendingDelete) {
                    await conn.sendRequest(rpc.chatDelete, { chatId });
                    // Don't rely on chat/deleted: an already-gone chat yields none.
                    chatMeta.remove(chatId);
                    session.chatState.removeEntry(chatId);
                    sendToRenderer('chat/deleted', chatId);
                    changed = true;
                } else if (meta.pendingTitle) {
                    await conn.sendRequest(rpc.chatUpdate, { chatId, title: meta.pendingTitle });
                    session.chatState.setTitle(chatId, meta.pendingTitle);
                    chatMeta.update(chatId, { pendingTitle: undefined });
                    changed = true;
                }
            } catch (err) {
                console.warn('[Bridge] Could not apply a pending change to chat', chatId, err);
            }
        }
        if (changed) sendChatListUpdate();
    }

    // ── Sidebar IPC ──

    /** `ipcMain.on` that only listens to the main window (see isTrustedSender). */
    function onTrusted<T>(channel: string, handler: (data: T) => void): void {
        ipcMain.on(channel, (event: IpcMainEvent, data: T) => {
            if (!isTrustedSender(event, mainWindow)) {
                console.warn(`[Bridge] Rejected ${channel} from untrusted sender:`, event.sender.id);
                return;
            }
            handler(data);
        });
    }

    onTrusted<string>('chat-select', (chatId) => {
        if (typeof chatId !== 'string') return;
        // Clicking the pending "New Chat" placeholder — keep showing the empty chat
        if (chatId === PENDING_CHAT_ID) {
            const session = sessionManager.getSessionForChat(chatId);
            if (session) {
                sessionManager.activeSessionId = session.id;
                sendSessionContext(session);
                requestWake(session);
            }
            sendToRenderer('chat/createNewChat', {});
            sendChatListUpdate();
            return;
        }

        // Selecting a real chat — remove any pending placeholders. A side
        // question opened as a chat joins the sidebar.
        for (const s of sessionManager.getAllSessions()) {
            s.chatState.removePendingChat();
            s.chatState.promoteAside(chatId);
        }

        const session = sessionManager.getSessionForChat(chatId);
        if (session) {
            selectChatInSession(session, chatId);
        } else {
            // Session not found — at least keep the renderer in sync.
            sendToRenderer('chat/selectChat', chatId);
            sendChatListUpdate();
        }
    });

    onTrusted<{ sessionId?: string } | undefined>('chat-new', (data) => {
        const targetSessionId = (typeof data?.sessionId === 'string' ? data.sessionId : null)
            ?? sessionManager.activeSessionId;
        newChatIn(targetSessionId ? sessionManager.getSession(targetSessionId) : undefined);
    });

    // Delete a chat. `delayMs` opens an undo window: the chat disappears
    // right away and the server is only told once it elapses, unless
    // `chat-cancel-delete` arrives first. A bare chatId string (the older
    // payload) deletes immediately.
    onTrusted<string | { chatId?: string; delayMs?: number }>('chat-delete', (payload) => {
        const { chatId, delayMs } = typeof payload === 'string' ? { chatId: payload, delayMs: 0 } : (payload ?? {});
        if (typeof chatId !== 'string' || chatId === PENDING_CHAT_ID) return;
        const delay = typeof delayMs === 'number' && delayMs > 0 ? Math.min(delayMs, 60_000) : 0;
        // A newer request replaces one still inside its undo window.
        const existing = pendingDeletes.get(chatId);
        if (existing) {
            clearTimeout(existing);
            pendingDeletes.delete(chatId);
        }
        if (delay === 0) {
            void performDelete(chatId);
            return;
        }
        pendingDeletes.set(chatId, setTimeout(() => {
            pendingDeletes.delete(chatId);
            void performDelete(chatId);
        }, delay));
        const session = sessionManager.getSessionForChat(chatId);
        if (!session) return;
        const wasViewing = session.id === sessionManager.activeSessionId
            && session.chatState.selectedChatId === chatId;
        const before = wasViewing ? visibleChatIds(session) : [];
        session.chatState.hide(chatId);
        if (wasViewing) {
            selectNeighbourOf(session, chatId, before);
        } else {
            sendChatListUpdate();
        }
    });

    onTrusted<{ chatId?: string } | undefined>('chat-cancel-delete', (data) => {
        const chatId = data?.chatId;
        if (typeof chatId !== 'string') return;
        const timer = pendingDeletes.get(chatId);
        if (timer) {
            clearTimeout(timer);
            pendingDeletes.delete(chatId);
        }
        if (chatMeta?.get(chatId).pendingDelete) chatMeta.update(chatId, { pendingDelete: false });
        sessionManager.getSessionForChat(chatId)?.chatState.unhide(chatId);
        sendChatListUpdate();
    });

    onTrusted<{ chatId?: string; title?: string } | undefined>('chat-rename', (data) => {
        const chatId = data?.chatId;
        const title = typeof data?.title === 'string' ? data.title.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
        if (typeof chatId !== 'string' || chatId === PENDING_CHAT_ID || !title) return;
        void renameChat(chatId, title);
    });

    onTrusted<{ chatId?: string; pinned?: boolean } | undefined>('chat-set-pinned', (data) => {
        if (typeof data?.chatId !== 'string' || data.chatId === PENDING_CHAT_ID || !chatMeta) return;
        chatMeta.update(data.chatId, { pinned: data.pinned === true });
        sendChatListUpdate();
    });

    onTrusted<{ chatId?: string; archived?: boolean } | undefined>('chat-set-archived', (data) => {
        if (typeof data?.chatId !== 'string' || data.chatId === PENDING_CHAT_ID || !chatMeta) return;
        chatMeta.update(data.chatId, { archived: data.archived === true });
        sendChatListUpdate();
    });

    /**
     * Once a session's ECA server has initialized (`start()` resolved, or
     * it reached Running after an auto-restart), ask it for the persisted
     * chats of the workspace and merge them into the sidebar — replacing
     * entries seeded from the cache — then apply what was pending while it
     * was down (renames, deletes, a chat waiting to be opened). Runs once
     * per server connection. Failures are logged and swallowed so an older
     * server without `chat/list` doesn't break startup.
     */
    async function loadSessionChats(session: Session): Promise<void> {
        const conn = session.ecaServer.connection;
        if (!conn || loadedConnections.has(conn)) return;
        loadedConnections.add(conn);

        try {
            const { chats } = await conn.sendRequest(rpc.chatList, {});
            if (conn !== session.ecaServer.connection) return; // restarted meanwhile
            session.chatState.addServerKnownEntries(chats ?? []);
            // Chats the cache (or the previous run of this server) listed
            // but the server doesn't know anymore — deleted from another
            // ECA client meanwhile: gone here too, the webview included.
            // When it was the chat on screen, say so.
            const selected = session.chatState.selectedChatId;
            for (const staleId of session.chatState.staleCachedIds()) {
                const title = session.chatState.getEntry(staleId)?.title;
                forgetChat(session, staleId);
                if (staleId === selected && session.id === sessionManager.activeSessionId) {
                    sessionManager.emit('chat-missing', { sessionId: session.id, chatId: staleId, ...(title ? { title } : {}) });
                }
            }
            session.chatState.dropStaleCachedEntries();
            liveLoaded.add(session.id);
            hidePendingDeletes(session);
            sendChatListUpdate();
            void flushPendingChatOps(session, conn);
        } catch (err) {
            console.warn('[Bridge] chat/list failed (sidebar not auto-populated):', err);
        }
        flushPendingOpen(session);
    }

    /**
     * App is quitting: deletions still inside their undo window become
     * pending deletes, applied the next time their workspace wakes.
     */
    function flushPendingDeletes(): void {
        for (const [chatId, timer] of pendingDeletes) {
            clearTimeout(timer);
            chatMeta?.update(chatId, { pendingDelete: true });
        }
        pendingDeletes.clear();
    }

    return {
        attachSession,
        registerServerNotifications,
        sendSessionListUpdate,
        sendWorkspaceListUpdate,
        sendChatListUpdate,
        loadSessionChats,
        selectChat: selectChatInSession,
        newChatIn,
        hidePendingDeletes,
        flushPendingDeletes,
        flushChatCache,
        dropQueuedMessages,
        hasRunningJobs,
    };
}

export type Bridge = ReturnType<typeof createBridge>;
