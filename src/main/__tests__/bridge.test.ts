import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';

// ── Electron mock ──
//
// We fake ipcMain as a minimal channel registry. bridge.ts registers
// several `ipcMain.on` handlers during createBridge; we capture them
// and invoke them directly in tests.
const ipcHandlers = vi.hoisted(() => new Map<string, (event: unknown, ...args: unknown[]) => void>());
const shellMock = vi.hoisted(() => ({
    showItemInFolder: vi.fn(),
    openPath: vi.fn(async () => ''),
    openExternal: vi.fn(async () => {}),
}));

vi.mock('electron', () => ({
    ipcMain: {
        on: (channel: string, handler: (event: unknown, ...args: unknown[]) => void): void => {
            ipcHandlers.set(channel, handler);
        },
    },
    shell: shellMock,
}));

// Stub the router so we can tell when it was called without actually
// exercising a real JSON-RPC connection.
const dispatchMock = vi.hoisted(() => vi.fn(async () => true));
const dispatchLocalMock = vi.hoisted(() => vi.fn((_ctx: unknown, message: { type: string }) => ['editor/readGlobalConfig', 'editor/saveImage'].includes(message.type)));
vi.mock('../router', () => ({ dispatch: dispatchMock, dispatchLocal: dispatchLocalMock }));

// log-store: the Logs tab handlers reach for this; keep it trivial.
vi.mock('../log-store', () => ({
    getLogStore: () => ({
        snapshot: () => [],
        clear: vi.fn(),
        logFilePath: () => null,
        append: vi.fn(),
    }),
}));

// EcaServer is only referenced for the EcaServerStatus enum; the
// session-manager mock provides its own stub.
vi.mock('../server', () => ({
    EcaServerStatus: {
        Stopped: 'Stopped',
        Starting: 'Starting',
        Initializing: 'Initializing',
        Running: 'Running',
        Failed: 'Failed',
    },
}));

import { createBridge, dropSessionCaches } from '../bridge';
import { ChatState } from '../chat-state';
import { CONTENT_BATCH_MS, CONTENT_BATCH_MAX_EVENTS } from '../constants';

// ── Test doubles ──

/**
 * Minimal stand-in for a vscode-jsonrpc MessageConnection. Records the
 * notification/request handlers the bridge registers (keyed by the rpc
 * type's `.method`) so tests can invoke them as if the server had sent
 * the notification.
 */
function makeFakeConnection() {
    const notificationHandlers = new Map<string, (params: never) => void>();
    return {
        onNotification: (type: { method: string }, handler: (params: never) => void): void => {
            notificationHandlers.set(type.method, handler);
        },
        onRequest: vi.fn(),
        sendRequest: vi.fn(async () => ({})),
        sendNotification: vi.fn(),
        /** Fire a fake server notification by method name. */
        notify: (method: string, params: unknown): void => {
            const handler = notificationHandlers.get(method);
            if (!handler) throw new Error(`no handler registered for ${method}`);
            handler(params as never);
        },
    };
}

interface FakeSession {
    id: string;
    workspaceFolder: { name: string; uri: string };
    lastActive?: number;
    ecaServer: {
        status: string;
        connection: unknown;
        onStatusChanged: (s: string) => void;
        onProgress?: () => void;
        onConnectionReady?: () => void;
    };
    chatState: {
        rehydrate: ReturnType<typeof vi.fn>;
        replayChats: ReturnType<typeof vi.fn>;
        getChatListUpdate: () => { entries: { id: string }[]; selectedId: null };
        removePendingChat: ReturnType<typeof vi.fn>;
        addPendingNewChat: ReturnType<typeof vi.fn>;
        pushContentEvent: ReturnType<typeof vi.fn>;
        markAsSubagent: ReturnType<typeof vi.fn>;
        isSubagent: () => boolean;
        addOrUpdateEntry: ReturnType<typeof vi.fn>;
        updateStatus: ReturnType<typeof vi.fn>;
        markToolCallWaitingApproval: ReturnType<typeof vi.fn>;
        markToolCallNotWaitingApproval: ReturnType<typeof vi.fn>;
        cachePayload: ReturnType<typeof vi.fn>;
        resetRuntimeState: ReturnType<typeof vi.fn>;
        getEntry: () => undefined;
        clearUnread: ReturnType<typeof vi.fn>;
        markUnread: ReturnType<typeof vi.fn>;
        getCacheableChats: () => unknown[];
        staleCachedIds: () => string[];
        dropStaleCachedEntries: () => string[];
        addServerKnownEntries: ReturnType<typeof vi.fn>;
        hasEntry: () => boolean;
        hasBeenOpened: () => boolean;
        hide: ReturnType<typeof vi.fn>;
        unhide: ReturnType<typeof vi.fn>;
        isHidden: () => boolean;
        selectedChatId: string | null;
    };
}

function makeFakeSession(id = 's-1'): FakeSession {
    return {
        id,
        workspaceFolder: { name: 'demo', uri: 'file:///tmp/demo' },
        ecaServer: {
            status: 'Running',
            connection: {}, // any truthy value — router is mocked so we don't care
            onStatusChanged: () => {},
        },
        chatState: {
            rehydrate: vi.fn(),
            replayChats: vi.fn(),
            getChatListUpdate: () => ({ entries: [], selectedId: null }),
            removePendingChat: vi.fn(),
            addPendingNewChat: vi.fn(),
            pushContentEvent: vi.fn(),
            markAsSubagent: vi.fn(),
            isSubagent: () => false,
            addOrUpdateEntry: vi.fn(),
            updateStatus: vi.fn(),
            markToolCallWaitingApproval: vi.fn(),
            markToolCallNotWaitingApproval: vi.fn(),
            cachePayload: vi.fn(),
            resetRuntimeState: vi.fn(),
            getEntry: () => undefined,
            clearUnread: vi.fn(),
            markUnread: vi.fn(),
            getCacheableChats: () => [],
            staleCachedIds: () => [],
            dropStaleCachedEntries: () => [],
            addServerKnownEntries: vi.fn(),
            hasEntry: () => false,
            hasBeenOpened: () => false,
            hide: vi.fn(),
            unhide: vi.fn(),
            isHidden: () => false,
            selectedChatId: null,
        },
    };
}

function makeFakeSessionManager(sessions: Array<FakeSession | RealSession> = []): EventEmitter & {
    getActiveSession: () => FakeSession | RealSession | undefined;
    getAllSessions: () => Array<FakeSession | RealSession>;
    getSession: (id: string) => FakeSession | RealSession | undefined;
    getSessionForChat: (id: string) => FakeSession | RealSession | undefined;
    getSessionInfoList: () => { sessions: unknown[]; activeSessionId: string | null };
    getWorkspaceInfoList: () => { workspaces: unknown[]; activeWorkspaceId: string | null };
    activeSessionId: string | null;
} {
    const emitter = new EventEmitter();
    const api = Object.assign(emitter, {
        activeSessionId: sessions[0]?.id ?? null,
        getActiveSession: () => sessions.find((s) => s.id === api.activeSessionId),
        getAllSessions: () => sessions,
        getSession: (id: string) => sessions.find((s) => s.id === id),
        getSessionForChat: (chatId: string) => sessions.find((s) => s.chatState.hasEntry(chatId)),
        getSessionInfoList: () => ({ sessions: [], activeSessionId: api.activeSessionId }),
        getWorkspaceInfoList: () => ({ workspaces: [], activeWorkspaceId: api.activeSessionId }),
    });
    return api;
}

/** A session with a real ChatState, for behaviour that depends on entries. */
interface RealSession {
    id: string;
    workspaceFolder: { name: string; uri: string };
    lastActive: number;
    expanded: boolean;
    ecaServer: {
        status: string;
        connection: ReturnType<typeof makeFakeConnection> | null;
        onStatusChanged: (s: string) => void;
        onProgress?: () => void;
        onConnectionReady?: () => void;
    };
    chatState: ChatState;
}

function makeRealSession(id: string, status = 'Running'): RealSession {
    const workspaceFolder = { name: id, uri: `file:///tmp/${id}` };
    return {
        id,
        workspaceFolder,
        lastActive: 0,
        expanded: true,
        ecaServer: {
            status,
            connection: status === 'Stopped' ? null : makeFakeConnection(),
            onStatusChanged: () => {},
        },
        chatState: new ChatState([workspaceFolder], id),
    };
}

/** In-memory stand-in for ChatMetaStore. */
function makeMetaStore() {
    const chats = new Map<string, Record<string, unknown>>();
    return {
        chats,
        get: (id: string) => ({ ...(chats.get(id) ?? {}) }),
        update: vi.fn((id: string, patch: Record<string, unknown>) => {
            const merged = { ...(chats.get(id) ?? {}), ...patch };
            for (const [k, v] of Object.entries(merged)) {
                if (v === undefined || v === false) Reflect.deleteProperty(merged, k);
            }
            if (Object.keys(merged).length) chats.set(id, merged);
            else chats.delete(id);
            return merged;
        }),
        remove: vi.fn((id: string) => { chats.delete(id); }),
        pendingChatIds: () => Array.from(chats.entries())
            .filter(([, m]) => m.pendingDelete || m.pendingTitle !== undefined)
            .map(([id]) => id),
    };
}

function makeFakeMainWindow(id = 1): {
    isDestroyed: () => boolean;
    webContents: EventEmitter & {
        id: number;
        send: ReturnType<typeof vi.fn>;
    };
} {
    const webContents = Object.assign(new EventEmitter(), {
        id,
        send: vi.fn(),
    });
    return {
        isDestroyed: () => false,
        webContents,
    };
}

// ── Tests ──

describe('bridge', () => {
    beforeEach(() => {
        ipcHandlers.clear();
        dispatchMock.mockClear();
        dispatchMock.mockResolvedValue(true);
        shellMock.showItemInFolder.mockClear();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    describe('dropSessionCaches', () => {
        it('is exported and is a no-op on an unknown session id', () => {
            expect(typeof dropSessionCaches).toBe('function');
            expect(() => dropSessionCaches('never-existed')).not.toThrow();
        });
    });

    describe('IPC sender validation', () => {
        it('rejects webview-message IPC from an untrusted sender', async () => {
            const session = makeFakeSession();
            const sessionManager = makeFakeSessionManager([session]);
            const mainWindow = makeFakeMainWindow(1);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            createBridge(mainWindow as any, sessionManager as any);

            const handler = ipcHandlers.get('webview-message');
            expect(handler).toBeDefined();

            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            // Simulate an event originating from a *different* webContents id
            const untrustedEvent = { sender: { id: 99 } };
            await handler!(untrustedEvent, { type: 'chat/promptStop', data: { chatId: 'x' } });

            expect(dispatchMock).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalledWith(
                expect.stringContaining('untrusted sender'),
                99,
            );
            warn.mockRestore();
        });

        it('rejects malformed payloads from a trusted sender', async () => {
            const session = makeFakeSession();
            const sessionManager = makeFakeSessionManager([session]);
            const mainWindow = makeFakeMainWindow(1);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            createBridge(mainWindow as any, sessionManager as any);

            const handler = ipcHandlers.get('webview-message');
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const event = { sender: { id: 1 } };

            await handler!(event, null);
            await handler!(event, { type: 42, data: {} });
            await handler!(event, 'not an object');

            expect(dispatchMock).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalled();
            warn.mockRestore();
        });

        it('dispatches messages from a trusted sender', async () => {
            const session = makeFakeSession();
            const sessionManager = makeFakeSessionManager([session]);
            const mainWindow = makeFakeMainWindow(1);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            createBridge(mainWindow as any, sessionManager as any);

            const handler = ipcHandlers.get('webview-message');
            const event = { sender: { id: 1 } };
            await handler!(event, { type: 'chat/promptStop', data: { chatId: 'x' } });

            expect(dispatchMock).toHaveBeenCalledOnce();
        });
    });

    describe('logs/* IPC handlers', () => {
        it('does not require an active session for logs/snapshot', async () => {
            const sessionManager = makeFakeSessionManager([]); // no sessions!
            const mainWindow = makeFakeMainWindow(1);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            createBridge(mainWindow as any, sessionManager as any);

            const handler = ipcHandlers.get('webview-message')!;
            const event = { sender: { id: 1 } };

            // Should not throw and should NOT invoke dispatch.
            await handler(event, { type: 'logs/snapshot', data: {} });
            expect(dispatchMock).not.toHaveBeenCalled();
        });
    });

    describe('session-removed event handler', () => {
        it('drops session-scoped caches on session-removed (observable via rehydration)', () => {
            const session = makeFakeSession('s-A');
            const sessionManager = makeFakeSessionManager([session]);
            const mainWindow = makeFakeMainWindow(1);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            createBridge(mainWindow as any, sessionManager as any);

            // Emit session-removed — should simply not throw even when
            // caches are empty. Without a fake JSON-RPC connection we
            // can't populate the caches from inside the bridge, but
            // the listener is wired and calling dropSessionCaches on
            // an unknown id is a safe no-op.
            expect(() => {
                sessionManager.emit('session-removed', 's-A');
            }).not.toThrow();

            // Subsequent calls are idempotent (map.delete on missing
            // key is a no-op) — verifies the handler doesn't leave the
            // module in a wedged state.
            expect(() => {
                sessionManager.emit('session-removed', 's-A');
            }).not.toThrow();
        });
    });

    describe('sidebar IPC registration', () => {
        it('registers chat-select, chat-new, chat-delete channels', () => {
            const sessionManager = makeFakeSessionManager([]);
            const mainWindow = makeFakeMainWindow(1);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            createBridge(mainWindow as any, sessionManager as any);

            expect(ipcHandlers.has('webview-message')).toBe(true);
            expect(ipcHandlers.has('chat-select')).toBe(true);
            expect(ipcHandlers.has('chat-new')).toBe(true);
            expect(ipcHandlers.has('chat-delete')).toBe(true);
        });
    });

    describe('rehydration on reload', () => {
        it('replays the chats on webview/ready, every workspace\'s, not on did-finish-load', async () => {
            const s1 = makeFakeSession('s-1');
            const s2 = makeFakeSession('s-2');
            const sessionManager = makeFakeSessionManager([s1, s2]);
            sessionManager.activeSessionId = 's-1';
            const mainWindow = makeFakeMainWindow(1);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            createBridge(mainWindow as any, sessionManager as any);

            // The page loaded, but the webview may not listen yet: a replay
            // here could be lost, or land on top of the webview/ready one.
            mainWindow.webContents.emit('did-finish-load');
            expect(s1.chatState.rehydrate).not.toHaveBeenCalled();
            expect(s1.chatState.replayChats).not.toHaveBeenCalled();
            expect(s2.chatState.replayChats).not.toHaveBeenCalled();

            await ipcHandlers.get('webview-message')!({ sender: { id: 1 } }, { type: 'webview/ready', data: {} });

            // The active workspace with its folder and selection, the other's chats too.
            expect(s1.chatState.rehydrate).toHaveBeenCalledOnce();
            expect(s2.chatState.replayChats).toHaveBeenCalledOnce();
            expect(s2.chatState.rehydrate).not.toHaveBeenCalled();
        });

        it('tells the webview on webview/ready that it records dictation itself and saves images', async () => {
            const s1 = makeFakeSession('s-1');
            const sessionManager = makeFakeSessionManager([s1]);
            sessionManager.activeSessionId = 's-1';
            const mainWindow = makeFakeMainWindow(1);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            createBridge(mainWindow as any, sessionManager as any);

            await ipcHandlers.get('webview-message')!({ sender: { id: 1 } }, { type: 'webview/ready', data: {} });

            expect(mainWindow.webContents.send).toHaveBeenCalledWith('server-message', {
                type: 'editor/capabilities',
                data: { dictation: { recorder: 'webview' }, saveImage: true },
            });
        });
    });

    describe('createBridge return value', () => {
        it('exposes registerServerNotifications, sendSessionListUpdate, sendChatListUpdate, loadSessionChats', () => {
            const sessionManager = makeFakeSessionManager([]);
            const mainWindow = makeFakeMainWindow(1);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const api = createBridge(mainWindow as any, sessionManager as any);

            expect(typeof api.registerServerNotifications).toBe('function');
            expect(typeof api.sendSessionListUpdate).toBe('function');
            expect(typeof api.sendChatListUpdate).toBe('function');
            expect(typeof api.loadSessionChats).toBe('function');
        });
    });

    describe('content-event batching (issue #11)', () => {
        function serverMessages(mainWindow: ReturnType<typeof makeFakeMainWindow>): { type: string; data: unknown }[] {
            return mainWindow.webContents.send.mock.calls
                .filter(([channel]) => channel === 'server-message')
                .map(([, payload]) => payload as { type: string; data: unknown });
        }

        function contentEvent(i: number): unknown {
            return { chatId: 'c-1', role: 'assistant', content: { type: 'text', text: `t${i}` } };
        }

        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        function setup() {
            const session = makeFakeSession('s-1');
            const conn = makeFakeConnection();
            session.ecaServer.connection = conn;
            const sessionManager = makeFakeSessionManager([session]);
            const mainWindow = makeFakeMainWindow(1);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const bridge = createBridge(mainWindow as any, sessionManager as any);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            bridge.registerServerNotifications(session as any);
            return { session, conn, mainWindow };
        }

        it('coalesces a burst of chat/contentReceived into one chat/batchContentReceived', () => {
            const { conn, mainWindow } = setup();

            for (let i = 0; i < 5; i++) {
                conn.notify('chat/contentReceived', contentEvent(i));
            }

            // Nothing forwarded yet — the flush timer is pending.
            expect(serverMessages(mainWindow)).toHaveLength(0);

            vi.advanceTimersByTime(CONTENT_BATCH_MS + 1);

            const msgs = serverMessages(mainWindow);
            expect(msgs).toHaveLength(1);
            expect(msgs[0].type).toBe('chat/batchContentReceived');
            expect(msgs[0].data).toHaveLength(5);
        });

        it('flushes buffered content before any other message so ordering is preserved', () => {
            const { conn, mainWindow } = setup();

            conn.notify('chat/contentReceived', contentEvent(0));
            conn.notify('chat/contentReceived', contentEvent(1));
            conn.notify('chat/statusChanged', { chatId: 'c-1', status: 'idle' });

            const msgs = serverMessages(mainWindow);
            expect(msgs.map((m) => m.type)).toEqual([
                'chat/batchContentReceived',
                'chat/statusChanged',
            ]);
            expect(msgs[0].data).toHaveLength(2);
        });

        it('flushes immediately when the buffer reaches CONTENT_BATCH_MAX_EVENTS', () => {
            const { conn, mainWindow } = setup();

            for (let i = 0; i < CONTENT_BATCH_MAX_EVENTS; i++) {
                conn.notify('chat/contentReceived', contentEvent(i));
            }

            // No timer advance needed — the cap forces the flush.
            const msgs = serverMessages(mainWindow);
            expect(msgs).toHaveLength(1);
            expect(msgs[0].type).toBe('chat/batchContentReceived');
            expect(msgs[0].data).toHaveLength(CONTENT_BATCH_MAX_EVENTS);
        });

        it('drops the buffer on did-finish-load instead of double-applying via rehydrate', () => {
            const { conn, mainWindow } = setup();

            conn.notify('chat/contentReceived', contentEvent(0));
            mainWindow.webContents.emit('did-finish-load');
            vi.advanceTimersByTime(CONTENT_BATCH_MS + 1);

            // The buffered event must NOT surface as a live batch — it is
            // already part of the rehydration cache replayed by rehydrate().
            const batches = serverMessages(mainWindow)
                .filter((m) => m.type === 'chat/batchContentReceived');
            expect(batches).toHaveLength(0);
        });
    });

    describe('chat-scoped session routing', () => {
        it('routes chat/promptStop to the session that owns the chat, not the active one', async () => {
            const active = makeFakeSession('s-active');
            const owner = makeFakeSession('s-owner');
            const ownerConn = makeFakeConnection();
            owner.ecaServer.connection = ownerConn;
            const sessionManager = makeFakeSessionManager([active, owner]);
            sessionManager.activeSessionId = 's-active';
            sessionManager.getSessionForChat = (chatId: string) =>
                chatId === 'chat-b' ? owner : undefined;
            const mainWindow = makeFakeMainWindow(1);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            createBridge(mainWindow as any, sessionManager as any);

            const handler = ipcHandlers.get('webview-message')!;
            await handler({ sender: { id: 1 } }, { type: 'chat/promptStop', data: { chatId: 'chat-b' } });

            expect(dispatchMock).toHaveBeenCalledOnce();
            const ctx = (dispatchMock.mock.calls[0] as unknown[])[0] as { conn: unknown };
            expect(ctx.conn).toBe(ownerConn);
        });

        it('falls back to the active session for unknown chat ids', async () => {
            const active = makeFakeSession('s-active');
            const activeConn = makeFakeConnection();
            active.ecaServer.connection = activeConn;
            const sessionManager = makeFakeSessionManager([active]);
            const mainWindow = makeFakeMainWindow(1);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            createBridge(mainWindow as any, sessionManager as any);

            const handler = ipcHandlers.get('webview-message')!;
            await handler({ sender: { id: 1 } }, { type: 'chat/promptStop', data: { chatId: 'brand-new-uuid' } });

            expect(dispatchMock).toHaveBeenCalledOnce();
            const ctx = (dispatchMock.mock.calls[0] as unknown[])[0] as { conn: unknown };
            expect(ctx.conn).toBe(activeConn);
        });
    });

    describe('not-ready message queueing', () => {
        function setupStartingSession() {
            const session = makeFakeSession('s-1');
            session.ecaServer.status = 'Starting';
            session.ecaServer.connection = makeFakeConnection();
            const sessionManager = makeFakeSessionManager([session]);
            const mainWindow = makeFakeMainWindow(1);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const bridge = createBridge(mainWindow as any, sessionManager as any);
            // Installs the bridge's onStatusChanged (the one that flushes).
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            bridge.registerServerNotifications(session as any);
            const handler = ipcHandlers.get('webview-message')!;
            return { session, sessionManager, mainWindow, handler };
        }

        it('queues messages while the server is starting and replays them on Running', async () => {
            const { session, handler } = setupStartingSession();
            const log = vi.spyOn(console, 'log').mockImplementation(() => {});

            await handler({ sender: { id: 1 } }, { type: 'providers/list', data: { requestId: 'r-1' } });
            expect(dispatchMock).not.toHaveBeenCalled();

            // Server finishes initializing
            session.ecaServer.status = 'Running';
            session.ecaServer.onStatusChanged('Running');

            await vi.waitFor(() => expect(dispatchMock).toHaveBeenCalledOnce());
            const [, msg] = dispatchMock.mock.calls[0] as unknown[];
            expect(msg).toEqual({ type: 'providers/list', data: { requestId: 'r-1' } });
            log.mockRestore();
        });

        it('replays queued messages in arrival order', async () => {
            const { session, handler } = setupStartingSession();
            const log = vi.spyOn(console, 'log').mockImplementation(() => {});

            await handler({ sender: { id: 1 } }, { type: 'providers/list', data: { requestId: 'r-1' } });
            await handler({ sender: { id: 1 } }, { type: 'jobs/list', data: { requestId: 'r-2' } });

            session.ecaServer.status = 'Running';
            session.ecaServer.onStatusChanged('Running');

            await vi.waitFor(() => expect(dispatchMock).toHaveBeenCalledTimes(2));
            const types = dispatchMock.mock.calls.map((c) => ((c as unknown[])[1] as { type: string }).type);
            expect(types).toEqual(['providers/list', 'jobs/list']);
            log.mockRestore();
        });

        it('still serves webview/ready while the server is starting', async () => {
            const { session, handler } = setupStartingSession();

            await handler({ sender: { id: 1 } }, { type: 'webview/ready', data: {} });

            // Rehydration ran immediately — not queued.
            expect(session.chatState.rehydrate).toHaveBeenCalledOnce();

            session.ecaServer.status = 'Running';
            session.ecaServer.onStatusChanged('Running');
            await new Promise((r) => setTimeout(r, 0));

            // Nothing was queued, so nothing is dispatched on flush.
            expect(dispatchMock).not.toHaveBeenCalled();
        });

        it('tells the user once when the queue is full, instead of dropping messages silently', async () => {
            const { session, mainWindow, handler } = setupStartingSession();
            const log = vi.spyOn(console, 'log').mockImplementation(() => {});
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const toldFull = () => mainWindow.webContents.send.mock.calls
                .filter(([channel, payload]) => channel === 'workspace-event' && (payload as { type?: string }).type === 'queue-full');

            for (let i = 0; i < 53; i++) {
                await handler({ sender: { id: 1 } }, { type: 'jobs/list', data: { requestId: `r-${i}` } });
            }
            expect(toldFull()).toHaveLength(1);
            expect(toldFull()[0][1]).toMatchObject({ type: 'queue-full', workspaceId: 's-1', name: 'demo' });

            // Replayed once it runs: a later overflow is told again.
            session.ecaServer.status = 'Running';
            session.ecaServer.onStatusChanged('Running');
            await vi.waitFor(() => expect(dispatchMock).toHaveBeenCalledTimes(50));
            session.ecaServer.status = 'Starting';
            for (let i = 0; i < 51; i++) {
                await handler({ sender: { id: 1 } }, { type: 'jobs/list', data: { requestId: `again-${i}` } });
            }
            expect(toldFull()).toHaveLength(2);
            log.mockRestore();
            warn.mockRestore();
        });

        it('drops the queue when the session is removed', async () => {
            const { session, sessionManager, handler } = setupStartingSession();
            const log = vi.spyOn(console, 'log').mockImplementation(() => {});

            await handler({ sender: { id: 1 } }, { type: 'providers/list', data: { requestId: 'r-1' } });
            sessionManager.emit('session-removed', 's-1');

            session.ecaServer.status = 'Running';
            session.ecaServer.onStatusChanged('Running');
            await new Promise((r) => setTimeout(r, 0));

            expect(dispatchMock).not.toHaveBeenCalled();
            log.mockRestore();
        });
    });

    // ── Workspaces: sleeping, unread, chat organisation ──

    const trusted = { sender: { id: 1 } };

    function serverMessagesOf(mainWindow: ReturnType<typeof makeFakeMainWindow>): { type: string; data: unknown }[] {
        return mainWindow.webContents.send.mock.calls
            .filter(([channel]) => channel === 'server-message')
            .map(([, payload]) => payload as { type: string; data: unknown });
    }

    function lastChatListUpdate(mainWindow: ReturnType<typeof makeFakeMainWindow>) {
        const calls = mainWindow.webContents.send.mock.calls.filter(([channel]) => channel === 'chat-list-update');
        return calls[calls.length - 1]?.[1] as { entries: Array<Record<string, unknown>>; activeWorkspaceId: string | null };
    }

    function methodsCalled(conn: ReturnType<typeof makeFakeConnection>): string[] {
        return conn.sendRequest.mock.calls.map((c) => ((c as unknown[])[0] as { method: string }).method);
    }

    /** A fake server answering chat/list with `chats` and everything else with `{}`. */
    function serverWithChats(chats: Array<{ id: string; title: string }>) {
        const conn = makeFakeConnection();
        conn.sendRequest.mockImplementation((async (type: { method: string }) =>
            type.method === 'chat/list'
                ? { chats: chats.map((c) => ({ status: 'idle', messageCount: 1, ...c })) }
                : { found: true }) as never);
        return conn;
    }

    function setupWorkspace(status = 'Running') {
        const session = makeRealSession('ws-a', status);
        const sessionManager = makeFakeSessionManager([session]);
        const mainWindow = makeFakeMainWindow(1);
        const meta = makeMetaStore();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const bridge = createBridge(mainWindow as any, sessionManager as any, { chatMeta: meta as any });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        bridge.attachSession(session as any);
        const wake = vi.fn();
        sessionManager.on('wake-requested', wake);
        return { session, sessionManager, mainWindow, meta, bridge, wake, handler: ipcHandlers.get('webview-message')! };
    }

    describe('sleeping workspaces', () => {
        function setupAsleep() {
            const ctx = setupWorkspace('Stopped');
            ctx.session.chatState.addCachedEntries([
                { id: 'c1', title: 'Cached one', updatedAt: 200 },
                { id: 'c2', title: 'Cached two', updatedAt: 100 },
            ]);
            return ctx;
        }

        it('answers chat/list from the sidebar state without waking the workspace', async () => {
            const { mainWindow, wake, handler } = setupAsleep();

            await handler(trusted, { type: 'chat/list', data: { requestId: 'r-1', limit: 1 } });

            const answer = serverMessagesOf(mainWindow).find((m) => m.type === 'chat/list');
            expect(answer?.data).toEqual({
                requestId: 'r-1',
                chats: [{ id: 'c1', title: 'Cached one', updatedAt: 200, status: 'idle', messageCount: 0 }],
            });
            expect(wake).not.toHaveBeenCalled();
            expect(dispatchMock).not.toHaveBeenCalled();
        });

        it('serves the global config file locally, without waking or queueing', async () => {
            const { wake, handler } = setupAsleep();

            await handler(trusted, { type: 'editor/readGlobalConfig', data: { requestId: 'c-1' } });

            expect(dispatchLocalMock).toHaveBeenCalledWith(
                expect.objectContaining({ sendToRenderer: expect.any(Function) }),
                { type: 'editor/readGlobalConfig', data: { requestId: 'c-1' } },
            );
            expect(wake).not.toHaveBeenCalled();
            expect(dispatchMock).not.toHaveBeenCalled();
        });

        it('saves an image of a sleeping workspace\'s chat from the main window, without waking it', async () => {
            const { mainWindow, wake, handler } = setupAsleep();
            const data = { base64: 'iVBORw0KGgo=', mediaType: 'image/png', defaultName: 'eca-image.png' };

            await handler(trusted, { type: 'editor/saveImage', data });

            expect(dispatchLocalMock).toHaveBeenCalledWith({ sendToRenderer: expect.any(Function), mainWindow }, { type: 'editor/saveImage', data });
            expect(wake).not.toHaveBeenCalled();
            expect(dispatchMock).not.toHaveBeenCalled();
        });

        it('ignores the webview\'s trust default (server/setTrust) without waking', async () => {
            const { wake, handler } = setupAsleep();

            await handler(trusted, { type: 'server/setTrust', data: true });

            expect(wake).not.toHaveBeenCalled();
            expect(dispatchMock).not.toHaveBeenCalled();
        });

        it('answers incidental queries with empty results without waking', async () => {
            const { mainWindow, wake, handler } = setupAsleep();

            await handler(trusted, { type: 'chat/queryCommands', data: { requestId: 'q-1', query: '' } });

            expect(serverMessagesOf(mainWindow)).toContainEqual({
                type: 'chat/queryCommands',
                data: { commands: [], requestId: 'q-1' },
            });
            expect(wake).not.toHaveBeenCalled();
        });

        it('queues a prompt, wakes the workspace and replays the prompt once it runs', async () => {
            const { session, wake, handler } = setupAsleep();
            const log = vi.spyOn(console, 'log').mockImplementation(() => {});

            await handler(trusted, { type: 'chat/userPrompt', data: { chatId: 'c1', prompt: 'hi' } });
            expect(wake).toHaveBeenCalledWith('ws-a');
            expect(dispatchMock).not.toHaveBeenCalled();

            session.ecaServer.connection = serverWithChats([{ id: 'c1', title: 'Cached one' }]);
            session.ecaServer.status = 'Running';
            session.ecaServer.onStatusChanged('Running');

            await vi.waitFor(() => expect(dispatchMock).toHaveBeenCalledOnce());
            expect((dispatchMock.mock.calls[0] as unknown[])[1]).toMatchObject({ type: 'chat/userPrompt' });
            log.mockRestore();
        });

        it('selecting one of its chats wakes it, then the live list replaces the cache and the chat opens', async () => {
            const { session, wake, bridge } = setupAsleep();

            ipcHandlers.get('chat-select')!({ sender: { id: 1 } }, 'c2');
            expect(wake).toHaveBeenCalledWith('ws-a');
            expect(session.chatState.selectedChatId).toBe('c2');

            const conn = serverWithChats([{ id: 'c2', title: 'Server two' }]);
            session.ecaServer.connection = conn;
            session.ecaServer.status = 'Running';
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            await bridge.loadSessionChats(session as any);

            expect(methodsCalled(conn)).toEqual(['chat/list', 'chat/open']);
            // c1 is gone from the server: dropped. c2 takes the server's title.
            expect(session.chatState.getChatListUpdate().entries.map((e) => e.id)).toEqual(['c2']);
            expect(session.chatState.getEntry('c2')?.title).toBe('Server two');
        });

        it('rehydrates on webview/ready with no server connection, re-selecting a chat still being opened', async () => {
            const { session, mainWindow, handler } = setupAsleep();
            session.chatState.selectedChatId = 'c2';

            await handler(trusted, { type: 'webview/ready', data: {} });

            const types = serverMessagesOf(mainWindow).map((m) => m.type);
            expect(types).toContain('server/setWorkspaceFolders');
            expect(serverMessagesOf(mainWindow)).toContainEqual({ type: 'chat/selectChat', data: 'c2' });
        });

        it('loads a connection\'s chat list only once', async () => {
            const { session, bridge } = setupWorkspace('Running');
            const conn = serverWithChats([]);
            session.ecaServer.connection = conn;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            await bridge.loadSessionChats(session as any);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            await bridge.loadSessionChats(session as any);
            expect(methodsCalled(conn)).toEqual(['chat/list']);
        });

        it('resets running statuses when the server stops', () => {
            const { session } = setupWorkspace('Running');
            session.chatState.addOrUpdateEntry('c1', { title: 'One', status: 'running' });

            session.ecaServer.status = 'Stopped';
            session.ecaServer.onStatusChanged('Stopped');

            expect(session.chatState.getEntry('c1')?.status).toBe('idle');
        });

        it('settles the transcripts when the server stops mid-turn (webview + rehydration cache)', async () => {
            const { session, mainWindow, bridge } = setupWorkspace('Running');
            const conn = session.ecaServer.connection!;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            bridge.registerServerNotifications(session as any);
            session.chatState.addOrUpdateEntry('c1', { title: 'One', status: 'running' });
            const details = { type: 'fileChange', path: '/tmp/a.md', diff: '+x', linesAdded: 1, linesRemoved: 0 };
            conn.notify('chat/contentReceived', {
                chatId: 'c1',
                role: 'assistant',
                content: { type: 'toolCallRun', id: 't1', name: 'edit_file', origin: 'native', arguments: {}, manualApproval: true, details },
            });
            expect(lastChatListUpdate(mainWindow).entries[0]).toMatchObject({ id: 'c1', status: 'waiting-approval' });

            session.ecaServer.status = 'Stopped';
            session.ecaServer.onStatusChanged('Stopped');

            const settledContents = () => serverMessagesOf(mainWindow)
                .filter((m) => m.type === 'chat/batchContentReceived')
                .flatMap((m) => m.data as Array<{ content: Record<string, unknown> }>)
                .map((e) => e.content)
                .filter((c) => c.type !== 'toolCallRun');
            const expected = [
                expect.objectContaining({ type: 'toolCallRejected', id: 't1', name: 'edit_file', details }),
                { type: 'progress', state: 'finished' },
            ];
            await vi.waitFor(() => expect(settledContents()).toEqual(expected));
            expect(lastChatListUpdate(mainWindow).entries[0]).toMatchObject({ id: 'c1', status: 'idle' });

            // A reload replays the settled state too.
            const replayed: Array<{ content: Record<string, unknown> }> = [];
            session.chatState.rehydrate((type, data) => {
                if (type === 'chat/batchContentReceived') replayed.push(...(data as typeof replayed));
            }, []);
            expect(replayed.map((e) => e.content).filter((c) => c.type !== 'toolCallRun')).toEqual(expected);
        });
    });

    describe('long chats (incrementalUpdates)', () => {
        const meta = { total: 1200, returned: 50, beforeCursor: 'b1', afterCursor: null, compactionCursor: null };

        it('opens a cold chat with its newest messages and tells the webview where they sit', async () => {
            const { session, mainWindow, bridge } = setupWorkspace('Running');
            const conn = makeFakeConnection();
            conn.sendRequest.mockImplementation((async (type: { method: string }) =>
                type.method === 'chat/list'
                    ? { chats: [{ id: 'c1', title: 'Long one', status: 'idle', messageCount: 1200 }] }
                    : { found: true, chatId: 'c1', meta }) as never);
            session.ecaServer.connection = conn;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            await bridge.loadSessionChats(session as any);

            ipcHandlers.get('chat-select')!({ sender: { id: 1 } }, 'c1');

            await vi.waitFor(() => expect(serverMessagesOf(mainWindow)).toContainEqual({ type: 'chat/historyMeta', data: { chatId: 'c1', meta } }));
            const open = conn.sendRequest.mock.calls.find((c) => ((c as unknown[])[0] as { method: string }).method === 'chat/open') as unknown[];
            expect(open[1]).toEqual({ chatId: 'c1', limit: 50 });
            expect(session.chatState.getHistoryMeta('c1')).toEqual(meta);
        });

        it('a chat the server made (a fork) keeps where its newest messages sit, for a reload too', () => {
            const { session, mainWindow, bridge } = setupWorkspace('Running');
            const conn = session.ecaServer.connection!;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            bridge.registerServerNotifications(session as any);
            conn.notify('chat/opened', { chatId: 'fork-1', title: 'Long one (fork)', history: meta });

            expect(serverMessagesOf(mainWindow)).toContainEqual({ type: 'chat/opened', data: { chatId: 'fork-1', title: 'Long one (fork)', history: meta } });
            expect(session.chatState.getHistoryMeta('fork-1')).toEqual(meta);
            const sent: Array<[string, unknown]> = [];
            session.chatState.replayChats((type, data) => sent.push([type, data]));
            expect(sent).toContainEqual(['chat/historyMeta', { chatId: 'fork-1', meta }]);
        });

        it('a rollback truncates the transcript in place, in the webview and the reload cache', () => {
            const { session, mainWindow, bridge } = setupWorkspace('Running');
            const conn = session.ecaServer.connection!;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            bridge.registerServerNotifications(session as any);
            const say = (role: string, text: string, contentId?: string) => conn.notify('chat/contentReceived', {
                chatId: 'c1', role, content: { type: 'text', text, ...(contentId ? { contentId } : {}) },
            });
            say('user', 'one', 'u1');
            say('assistant', 'answer one');
            say('user', 'two', 'u2');
            say('assistant', 'answer two');

            conn.notify('chat/truncated', { chatId: 'c1', contentId: 'u2' });

            expect(serverMessagesOf(mainWindow)).toContainEqual({ type: 'chat/truncated', data: { chatId: 'c1', contentId: 'u2' } });
            const replayed: Array<{ content: { text?: string } }> = [];
            session.chatState.replayChats((type, data) => {
                if (type === 'chat/batchContentReceived') replayed.push(...(data as typeof replayed));
            });
            expect(replayed.map((e) => e.content.text)).toEqual(['one', 'answer one']);
        });
    });

    describe('unread chats', () => {
        it('marks a chat unread when it finishes while the user looks at another one', () => {
            const { session, bridge } = setupWorkspace('Running');
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            session.chatState.addOrUpdateEntry('c1', { title: 'One' });
            session.chatState.addOrUpdateEntry('c2', { title: 'Two' });
            session.chatState.selectedChatId = 'c2';
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            bridge.registerServerNotifications(session as any);
            const conn = session.ecaServer.connection!;

            conn.notify('chat/statusChanged', { chatId: 'c1', status: 'running' });
            conn.notify('chat/statusChanged', { chatId: 'c1', status: 'idle' });
            conn.notify('chat/statusChanged', { chatId: 'c2', status: 'running' });
            conn.notify('chat/statusChanged', { chatId: 'c2', status: 'idle' });

            expect(session.chatState.isUnread('c1')).toBe(true);
            expect(session.chatState.isUnread('c2')).toBe(false);

            ipcHandlers.get('chat-select')!({ sender: { id: 1 } }, 'c1');
            expect(session.chatState.isUnread('c1')).toBe(false);
            warn.mockRestore();
        });
    });

    describe('notification events', () => {
        const approvalCall = (chatId: string, id: string, extra: Record<string, unknown> = {}) => ({
            chatId,
            role: 'assistant',
            content: { type: 'toolCallRun', id, name: 'shell_command', origin: 'native', arguments: {}, manualApproval: true, ...extra },
        });

        it('announces the first tool call waiting for approval in a chat', () => {
            const { session, sessionManager, bridge } = setupWorkspace('Running');
            session.chatState.addOrUpdateEntry('c1', { title: 'One' });
            session.chatState.addOrUpdateEntry('c2', { title: 'Two' });
            session.chatState.selectedChatId = 'c2';
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            bridge.registerServerNotifications(session as any);
            const conn = session.ecaServer.connection!;
            const approvals = vi.fn();
            sessionManager.on('approval-needed', approvals);

            conn.notify('chat/contentReceived', approvalCall('c1', 't1', { summary: 'Run npm test' }));
            conn.notify('chat/contentReceived', approvalCall('c1', 't2')); // same chat, still waiting
            conn.notify('chat/contentReceived', approvalCall('c2', 't3'));

            expect(approvals.mock.calls.map(([e]) => e)).toEqual([
                { sessionId: 'ws-a', chatId: 'c1', viewing: false, detail: 'Run npm test' },
                // c2 is the selected chat of the active workspace.
                { sessionId: 'ws-a', chatId: 'c2', viewing: true, detail: 'shell_command' },
            ]);
        });

        it('tells a crash (Running → Failed) from a failed start', () => {
            const { session, sessionManager } = setupWorkspace('Starting');
            const crashes = vi.fn();
            sessionManager.on('server-crashed', crashes);

            session.ecaServer.onStatusChanged('Starting');
            session.ecaServer.onStatusChanged('Failed');
            expect(crashes).not.toHaveBeenCalled();

            session.ecaServer.onStatusChanged('Starting');
            session.ecaServer.onStatusChanged('Running');
            (session.ecaServer as { lastError?: string }).lastError = 'ECA server stopped unexpectedly (exit code 1)';
            session.ecaServer.onStatusChanged('Failed');
            expect(crashes).toHaveBeenCalledWith({ sessionId: 'ws-a', error: 'ECA server stopped unexpectedly (exit code 1)' });
        });

        it('lists a fork without taking the user there, and keeps a side question out of the sidebar', () => {
            const { session, bridge } = setupWorkspace('Running');
            session.chatState.addOrUpdateEntry('c1', { title: 'One' });
            session.chatState.selectedChatId = 'c1';
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            bridge.registerServerNotifications(session as any);
            const conn = session.ecaServer.connection!;

            session.chatState.expectBackgroundOpen();
            conn.notify('chat/opened', { chatId: 'fork-1', title: 'One (fork)' });
            expect(session.chatState.hasEntry('fork-1')).toBe(true);
            expect(session.chatState.selectedChatId).toBe('c1');

            session.chatState.markAside('aside-1');
            conn.notify('chat/opened', { chatId: 'aside-1', title: 'How does X work?' });
            expect(session.chatState.hasEntry('aside-1')).toBe(false);
            expect(session.chatState.selectedChatId).toBe('c1');

            // Nothing expected any more: a new chat is selected as before.
            conn.notify('chat/opened', { chatId: 'c2', title: 'Two' });
            expect(session.chatState.selectedChatId).toBe('c2');
        });

        it('lists a side question once it is opened as a chat', () => {
            const { session, mainWindow, bridge } = setupWorkspace('Running');
            session.chatState.addOrUpdateEntry('c1', { title: 'One' });
            session.chatState.selectedChatId = 'c1';
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            bridge.registerServerNotifications(session as any);
            const conn = session.ecaServer.connection!;
            session.chatState.markAside('aside-1');
            conn.notify('chat/opened', { chatId: 'aside-1', title: 'How does X work?' });

            ipcHandlers.get('chat-select')!(trusted, 'aside-1');

            expect(session.chatState.isAside('aside-1')).toBe(false);
            expect(session.chatState.getEntry('aside-1')?.title).toBe('How does X work?');
            expect(session.chatState.selectedChatId).toBe('aside-1');
            expect(serverMessagesOf(mainWindow)).toContainEqual({ type: 'chat/selectChat', data: 'aside-1' });
        });

        it('does not make a finished side question unread nor announce it', () => {
            const { session, sessionManager, bridge } = setupWorkspace('Running');
            session.chatState.addOrUpdateEntry('c1', { title: 'One' });
            session.chatState.selectedChatId = 'c1';
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            bridge.registerServerNotifications(session as any);
            const conn = session.ecaServer.connection!;
            const finished = vi.fn();
            sessionManager.on('chat-finished', finished);

            session.chatState.markAside('aside-1');
            conn.notify('chat/opened', { chatId: 'aside-1', title: 'Side' });
            conn.notify('chat/statusChanged', { chatId: 'aside-1', status: 'running' });
            conn.notify('chat/statusChanged', { chatId: 'aside-1', status: 'idle' });
            expect(finished).not.toHaveBeenCalled();
            expect(session.chatState.getChatListUpdate().entries.find((e: { id: string }) => e.id === 'aside-1')?.unread).toBeFalsy();
        });

        it('passes what the server asks to show ($/showMessage) on, skipping empty ones', () => {
            const { session, sessionManager, bridge } = setupWorkspace('Running');
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            bridge.registerServerNotifications(session as any);
            const conn = session.ecaServer.connection!;
            const messages = vi.fn();
            sessionManager.on('server-message', messages);

            conn.notify('$/showMessage', { type: 'error', message: 'Invalid config.json' });
            conn.notify('$/showMessage', { type: 'warning', message: '  ' });
            conn.notify('$/showMessage', {});

            expect(messages.mock.calls.map(([e]) => e)).toEqual([
                { sessionId: 'ws-a', level: 'error', message: 'Invalid config.json' },
            ]);
        });
    });

    describe('deleting with undo', () => {
        afterEach(() => {
            vi.useRealTimers();
        });

        function setupTwoChats() {
            const ctx = setupWorkspace('Running');
            ctx.session.chatState.addOrUpdateEntry('c1', { title: 'One', updatedAt: 100 });
            ctx.session.chatState.addOrUpdateEntry('c2', { title: 'Two', updatedAt: 200 });
            ctx.session.chatState.selectedChatId = 'c2';
            ctx.session.chatState.cachePayload('c1', { chatId: 'c1' });
            ctx.session.chatState.cachePayload('c2', { chatId: 'c2' });
            return ctx;
        }

        it('hides the chat at once, shows its neighbour, and deletes it when the window elapses', async () => {
            vi.useFakeTimers();
            const { session } = setupTwoChats();
            const conn = session.ecaServer.connection!;

            ipcHandlers.get('chat-delete')!({ sender: { id: 1 } }, { chatId: 'c2', delayMs: 5000 });

            expect(session.chatState.getChatListUpdate().entries.map((e) => e.id)).toEqual(['c1']);
            expect(session.chatState.selectedChatId).toBe('c1');
            expect(methodsCalled(conn)).not.toContain('chat/delete');

            await vi.advanceTimersByTimeAsync(5000);
            expect(conn.sendRequest).toHaveBeenCalledWith(expect.objectContaining({ method: 'chat/delete' }), { chatId: 'c2' });
        });

        it('cancel-delete brings the chat back and never tells the server', async () => {
            vi.useFakeTimers();
            const { session } = setupTwoChats();
            const conn = session.ecaServer.connection!;

            ipcHandlers.get('chat-delete')!({ sender: { id: 1 } }, { chatId: 'c1', delayMs: 5000 });
            ipcHandlers.get('chat-cancel-delete')!({ sender: { id: 1 } }, { chatId: 'c1' });
            await vi.advanceTimersByTimeAsync(6000);

            expect(session.chatState.getChatListUpdate().entries.map((e) => e.id)).toEqual(['c2', 'c1']);
            expect(methodsCalled(conn)).not.toContain('chat/delete');
        });

        it('remembers a delete made while asleep and applies it when the workspace wakes', async () => {
            const { session, meta, bridge } = setupWorkspace('Stopped');
            session.chatState.addCachedEntries([
                { id: 'c1', title: 'One', updatedAt: 200 },
                { id: 'c2', title: 'Two', updatedAt: 100 },
            ]);

            ipcHandlers.get('chat-delete')!({ sender: { id: 1 } }, 'c1');
            expect(meta.get('c1')).toEqual({ pendingDelete: true });
            expect(session.chatState.getChatListUpdate().entries.map((e) => e.id)).toEqual(['c2']);

            const conn = serverWithChats([{ id: 'c1', title: 'One' }, { id: 'c2', title: 'Two' }]);
            session.ecaServer.connection = conn;
            session.ecaServer.status = 'Running';
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            await bridge.loadSessionChats(session as any);

            await vi.waitFor(() => expect(methodsCalled(conn)).toContain('chat/delete'));
            await vi.waitFor(() => expect(session.chatState.hasEntry('c1')).toBe(false));
            expect(meta.get('c1')).toEqual({});
        });

        it('an immediate delete replaces one still in its undo window (sent once)', async () => {
            vi.useFakeTimers();
            const { session } = setupTwoChats();
            const conn = session.ecaServer.connection!;

            ipcHandlers.get('chat-delete')!(trusted, { chatId: 'c1', delayMs: 5000 });
            ipcHandlers.get('chat-delete')!(trusted, 'c1');
            await vi.advanceTimersByTimeAsync(6000);

            expect(methodsCalled(conn).filter((m) => m === 'chat/delete')).toHaveLength(1);
        });

        it('ignores sidebar chat IPC from an untrusted sender', () => {
            const { session } = setupTwoChats();
            const conn = session.ecaServer.connection!;
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

            ipcHandlers.get('chat-delete')!({ sender: { id: 99 } }, 'c1');
            ipcHandlers.get('chat-rename')!({ sender: { id: 99 } }, { chatId: 'c1', title: 'Hijacked' });

            expect(methodsCalled(conn)).toEqual([]);
            expect(session.chatState.getEntry('c1')?.title).toBe('One');
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('untrusted sender'), 99);
            warn.mockRestore();
        });
    });

    describe('renaming', () => {
        it('renames through chat/update when the server runs', async () => {
            const { session, meta } = setupWorkspace('Running');
            session.chatState.addOrUpdateEntry('c1', { title: 'Old' });
            const conn = session.ecaServer.connection!;

            ipcHandlers.get('chat-rename')!({ sender: { id: 1 } }, { chatId: 'c1', title: '  New   name ' });

            expect(session.chatState.getEntry('c1')?.title).toBe('New name');
            await vi.waitFor(() => expect(conn.sendRequest).toHaveBeenCalledWith(
                expect.objectContaining({ method: 'chat/update' }), { chatId: 'c1', title: 'New name' },
            ));
            expect(meta.get('c1')).toEqual({});
        });

        it('keeps a rename made while asleep and sends it when the workspace wakes', async () => {
            const { session, meta, bridge, mainWindow } = setupWorkspace('Stopped');
            session.chatState.addCachedEntries([{ id: 'c1', title: 'Old', updatedAt: 1 }]);

            ipcHandlers.get('chat-rename')!({ sender: { id: 1 } }, { chatId: 'c1', title: 'Renamed' });
            expect(meta.get('c1')).toEqual({ pendingTitle: 'Renamed' });
            expect(lastChatListUpdate(mainWindow).entries[0]).toMatchObject({ id: 'c1', title: 'Renamed' });

            const conn = serverWithChats([{ id: 'c1', title: 'Old' }]);
            session.ecaServer.connection = conn;
            session.ecaServer.status = 'Running';
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            await bridge.loadSessionChats(session as any);

            await vi.waitFor(() => expect(conn.sendRequest).toHaveBeenCalledWith(
                expect.objectContaining({ method: 'chat/update' }), { chatId: 'c1', title: 'Renamed' },
            ));
            await vi.waitFor(() => expect(meta.get('c1')).toEqual({}));
            expect(session.chatState.getEntry('c1')?.title).toBe('Renamed');
        });

        it('ignores blank titles', () => {
            const { session } = setupWorkspace('Running');
            session.chatState.addOrUpdateEntry('c1', { title: 'Keep' });
            ipcHandlers.get('chat-rename')!({ sender: { id: 1 } }, { chatId: 'c1', title: '   ' });
            expect(session.chatState.getEntry('c1')?.title).toBe('Keep');
        });

        it('renames right away while the server is still initializing', async () => {
            const { session, meta } = setupWorkspace('Initializing');
            session.chatState.addOrUpdateEntry('c1', { title: 'Old' });
            const conn = session.ecaServer.connection!;

            ipcHandlers.get('chat-rename')!(trusted, { chatId: 'c1', title: 'New' });

            await vi.waitFor(() => expect(conn.sendRequest).toHaveBeenCalledWith(
                expect.objectContaining({ method: 'chat/update' }), { chatId: 'c1', title: 'New' },
            ));
            expect(meta.get('c1')).toEqual({});
        });
    });

    describe('pins and archive', () => {
        it('overlays pinned / archived and the workspace id on chat-list updates', () => {
            const { session, mainWindow } = setupWorkspace('Running');
            session.chatState.addOrUpdateEntry('c1', { title: 'One' });
            session.chatState.addOrUpdateEntry('c2', { title: 'Two' });

            ipcHandlers.get('chat-set-pinned')!({ sender: { id: 1 } }, { chatId: 'c1', pinned: true });
            ipcHandlers.get('chat-set-archived')!({ sender: { id: 1 } }, { chatId: 'c2', archived: true });

            const update = lastChatListUpdate(mainWindow);
            const byId = Object.fromEntries(update.entries.map((e) => [e.id, e]));
            expect(byId.c1).toMatchObject({ pinned: true, workspaceId: 'ws-a' });
            expect(byId.c2).toMatchObject({ archived: true, workspaceId: 'ws-a' });
            expect(update.activeWorkspaceId).toBe('ws-a');
        });
    });

    function setupTwoWorkspaces(statusA = 'Stopped', statusB = 'Running', ids = ['ws-a', 'ws-b']) {
        const a = makeRealSession(ids[0], statusA);
        const b = makeRealSession(ids[1], statusB);
        const sessionManager = makeFakeSessionManager([a, b]);
        const mainWindow = makeFakeMainWindow(1);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const bridge = createBridge(mainWindow as any, sessionManager as any, { chatMeta: makeMetaStore() as any });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        bridge.attachSession(a as any);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        bridge.attachSession(b as any);
        const wake = vi.fn();
        sessionManager.on('wake-requested', wake);
        return { a, b, sessionManager, mainWindow, bridge, wake, handler: ipcHandlers.get('webview-message')! };
    }

    describe('switching workspaces', () => {
        it('replays a queued prompt into the workspace it was sent to, even after switching away', async () => {
            const { a, b, sessionManager, handler } = setupTwoWorkspaces();
            const log = vi.spyOn(console, 'log').mockImplementation(() => {});
            sessionManager.activeSessionId = a.id;
            // First prompt of a new chat in the sleeping workspace: its id
            // is unknown to every session.
            await handler(trusted, { type: 'chat/userPrompt', data: { chatId: 'brand-new', prompt: 'hi' } });
            sessionManager.activeSessionId = b.id;

            a.ecaServer.connection = serverWithChats([]);
            a.ecaServer.status = 'Running';
            a.ecaServer.onStatusChanged('Running');

            await vi.waitFor(() => expect(dispatchMock).toHaveBeenCalledOnce());
            const ctx = (dispatchMock.mock.calls[0] as unknown[])[0] as { chatState: unknown };
            expect(ctx.chatState).toBe(a.chatState);
            log.mockRestore();
        });

        it('a chat opened by a background workspace never pulls the user back to it', () => {
            const { a, b, sessionManager, mainWindow, bridge } = setupTwoWorkspaces('Running', 'Running');
            sessionManager.activeSessionId = b.id;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            bridge.registerServerNotifications(a as any);

            a.ecaServer.connection!.notify('chat/opened', { chatId: 'n1', title: 'New one' });

            expect(sessionManager.activeSessionId).toBe(b.id);
            expect(a.chatState.selectedChatId).toBe('n1'); // its own selection, for later
            expect(lastChatListUpdate(mainWindow).activeWorkspaceId).toBe(b.id);
        });

        it('does not open a chat picked while its workspace slept once the user moved elsewhere', async () => {
            const { a, b, sessionManager, bridge, wake } = setupTwoWorkspaces();
            a.chatState.addCachedEntries([{ id: 'x', title: 'X', updatedAt: 1 }]);

            ipcHandlers.get('chat-select')!(trusted, 'x');
            expect(wake).toHaveBeenCalledWith(a.id);
            sessionManager.activeSessionId = b.id;

            const conn = serverWithChats([{ id: 'x', title: 'X' }]);
            a.ecaServer.connection = conn;
            a.ecaServer.status = 'Running';
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            await bridge.loadSessionChats(a as any);

            expect(methodsCalled(conn)).toEqual(['chat/list']);
            expect(sessionManager.activeSessionId).toBe(b.id);
        });

        it('only shows the active workspace\'s background jobs, and forgets them when its server stops', () => {
            const { a, b, sessionManager, mainWindow, bridge } = setupTwoWorkspaces('Running', 'Running', ['ws-jobs-a', 'ws-jobs-b']);
            sessionManager.activeSessionId = a.id;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            bridge.registerServerNotifications(a as any);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            bridge.registerServerNotifications(b as any);
            const jobsSent = () => serverMessagesOf(mainWindow).filter((m) => m.type === 'jobs/updated');

            b.ecaServer.connection!.notify('jobs/updated', { jobs: [{ id: 'j1', status: 'running' }] });
            expect(jobsSent()).toEqual([]);
            expect(bridge.hasRunningJobs(b.id)).toBe(true);
            expect(bridge.hasRunningJobs(a.id)).toBe(false);

            a.ecaServer.connection!.notify('jobs/updated', { jobs: [{ id: 'j2', status: 'running' }] });
            expect(jobsSent()).toHaveLength(1);

            b.ecaServer.status = 'Stopped';
            b.ecaServer.onStatusChanged('Stopped');
            expect(bridge.hasRunningJobs(b.id)).toBe(false);
            dropSessionCaches(a.id);
        });
    });

    describe('waking on demand', () => {
        it('a prompt to a failed workspace with no restart pending wakes it', async () => {
            const { wake, handler } = setupWorkspace('Failed');
            const log = vi.spyOn(console, 'log').mockImplementation(() => {});

            await handler(trusted, { type: 'chat/userPrompt', data: { chatId: 'c1', prompt: 'hi' } });

            expect(wake).toHaveBeenCalledWith('ws-a');
            expect(dispatchMock).not.toHaveBeenCalled();
            log.mockRestore();
        });

        it('holds a message for a workspace being put to sleep, and asks to wake it again', async () => {
            const { session, wake, handler } = setupWorkspace('Running');
            (session.ecaServer as { isStopping?: boolean }).isStopping = true;
            const log = vi.spyOn(console, 'log').mockImplementation(() => {});

            await handler(trusted, { type: 'chat/userPrompt', data: { chatId: 'c1', prompt: 'hi' } });

            expect(dispatchMock).not.toHaveBeenCalled();
            expect(wake).toHaveBeenCalledWith('ws-a');
            log.mockRestore();
        });

        it('dropQueuedMessages keeps only picker changes', async () => {
            const { session, bridge, handler } = setupWorkspace('Stopped');
            const log = vi.spyOn(console, 'log').mockImplementation(() => {});
            await handler(trusted, { type: 'chat/selectedModelChanged', data: { chatId: 'c1', model: 'm' } });
            await handler(trusted, { type: 'chat/userPrompt', data: { chatId: 'c1', prompt: 'old' } });

            bridge.dropQueuedMessages(session.id);
            session.ecaServer.connection = serverWithChats([]);
            session.ecaServer.status = 'Running';
            session.ecaServer.onStatusChanged('Running');

            await vi.waitFor(() => expect(dispatchMock).toHaveBeenCalledOnce());
            expect((dispatchMock.mock.calls[0] as unknown[])[1]).toMatchObject({ type: 'chat/selectedModelChanged' });
            log.mockRestore();
        });
    });

    describe('subagent approvals', () => {
        it('count for the parent chat: its badge, one notification, settled when the server stops', async () => {
            const { session, sessionManager, mainWindow, bridge } = setupWorkspace('Running');
            session.chatState.addOrUpdateEntry('c1', { title: 'One' });
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            bridge.registerServerNotifications(session as any);
            const conn = session.ecaServer.connection!;
            const approvals = vi.fn();
            sessionManager.on('approval-needed', approvals);
            const subagentCall = (id: string) => ({
                chatId: 'sub-1',
                parentChatId: 'c1',
                role: 'assistant',
                content: { type: 'toolCallRun', id, name: 'shell_command', origin: 'native', arguments: {}, manualApproval: true },
            });

            conn.notify('chat/contentReceived', subagentCall('t1'));
            conn.notify('chat/contentReceived', subagentCall('t2'));

            expect(approvals).toHaveBeenCalledOnce();
            expect(approvals.mock.calls[0][0]).toMatchObject({ sessionId: 'ws-a', chatId: 'c1' });
            expect(lastChatListUpdate(mainWindow).entries[0]).toMatchObject({ id: 'c1', status: 'waiting-approval' });

            session.ecaServer.status = 'Stopped';
            session.ecaServer.onStatusChanged('Stopped');

            const rejected = () => serverMessagesOf(mainWindow)
                .filter((m) => m.type === 'chat/batchContentReceived')
                .flatMap((m) => m.data as Array<{ chatId: string; parentChatId?: string; content: { type: string; id?: string } }>)
                .filter((e) => e.content.type === 'toolCallRejected');
            await vi.waitFor(() => expect(rejected()).toHaveLength(2));
            expect(rejected()[0]).toMatchObject({ chatId: 'sub-1', parentChatId: 'c1', content: { id: 't1' } });
            expect(lastChatListUpdate(mainWindow).entries[0]).toMatchObject({ id: 'c1', status: 'idle' });
        });
    });

    describe('chats changed by other clients', () => {
        it('after the server stops, its next chat list drops chats deleted elsewhere and takes new titles', async () => {
            const { session, bridge } = setupWorkspace('Running');
            session.ecaServer.connection = serverWithChats([{ id: 'c1', title: 'One' }, { id: 'c2', title: 'Two' }]);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            await bridge.loadSessionChats(session as any);
            expect(session.chatState.hasEntry('c2')).toBe(true);

            session.ecaServer.status = 'Stopped';
            session.ecaServer.onStatusChanged('Stopped');
            // Meanwhile another ECA client deleted c2 and renamed c1.
            session.ecaServer.connection = serverWithChats([{ id: 'c1', title: 'One, renamed' }]);
            session.ecaServer.status = 'Running';
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            await bridge.loadSessionChats(session as any);

            expect(session.chatState.getChatListUpdate().entries.map((e) => e.id)).toEqual(['c1']);
            expect(session.chatState.getEntry('c1')?.title).toBe('One, renamed');
        });

        it('when waking, forgets cached chats the server no longer has — saying so for the one on screen', async () => {
            const { session, sessionManager, mainWindow, bridge, meta } = setupWorkspace('Stopped');
            session.chatState.addCachedEntries([
                { id: 'c1', title: 'Kept', updatedAt: 300 },
                { id: 'c2', title: 'Deleted elsewhere', updatedAt: 200 },
                { id: 'c3', title: 'Also gone', updatedAt: 100 },
            ]);
            session.chatState.selectedChatId = 'c2';
            meta.update('c3', { pinned: true });
            const missing = vi.fn();
            sessionManager.on('chat-missing', missing);

            const conn = serverWithChats([{ id: 'c1', title: 'Kept' }]);
            session.ecaServer.connection = conn;
            session.ecaServer.status = 'Running';
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            await bridge.loadSessionChats(session as any);

            expect(session.chatState.getChatListUpdate().entries.map((e) => e.id)).toEqual(['c1']);
            expect(serverMessagesOf(mainWindow)).toContainEqual({ type: 'chat/deleted', data: 'c2' });
            expect(serverMessagesOf(mainWindow)).toContainEqual({ type: 'chat/deleted', data: 'c3' });
            expect(meta.get('c3')).toEqual({});
            expect(missing).toHaveBeenCalledOnce();
            expect(missing).toHaveBeenCalledWith({ sessionId: 'ws-a', chatId: 'c2', title: 'Deleted elsewhere' });
            // Its neighbour takes over (and gets opened).
            expect(session.chatState.selectedChatId).toBe('c1');
            await vi.waitFor(() => expect(methodsCalled(conn)).toContain('chat/open'));
        });

        it('forgets a chat the server no longer knows when opening it, and says so', async () => {
            const { session, sessionManager, mainWindow, meta } = setupWorkspace('Running');
            session.chatState.addOrUpdateEntry('c1', { title: 'One', updatedAt: 1 });
            session.chatState.addOrUpdateEntry('c2', { title: 'Gone', updatedAt: 2 });
            meta.update('c2', { pinned: true });
            const conn = session.ecaServer.connection!;
            conn.sendRequest.mockImplementation((async (_type: unknown, params: { chatId?: string }) =>
                ({ found: params?.chatId !== 'c2' })) as never);
            const missing = vi.fn();
            sessionManager.on('chat-missing', missing);
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

            ipcHandlers.get('chat-select')!(trusted, 'c2');

            await vi.waitFor(() => expect(missing).toHaveBeenCalledWith({ sessionId: 'ws-a', chatId: 'c2', title: 'Gone' }));
            expect(session.chatState.hasEntry('c2')).toBe(false);
            expect(meta.get('c2')).toEqual({});
            expect(serverMessagesOf(mainWindow)).toContainEqual({ type: 'chat/deleted', data: 'c2' });
            expect(session.chatState.selectedChatId).toBe('c1');
            warn.mockRestore();
        });
    });

    describe('reload', () => {
        /** Transcripts as the webview builds them: content appends, `chat/cleared` (messages) empties. */
        function transcriptsOf(mainWindow: ReturnType<typeof makeFakeMainWindow>): Map<string, unknown[]> {
            const chats = new Map<string, unknown[]>();
            for (const m of serverMessagesOf(mainWindow)) {
                const data = m.data as { chatId?: string; messages?: boolean };
                if (m.type === 'chat/cleared' && data.messages && data.chatId) {
                    chats.set(data.chatId, []);
                } else if (m.type === 'chat/batchContentReceived') {
                    for (const e of m.data as Array<{ chatId: string }>) {
                        chats.set(e.chatId, [...(chats.get(e.chatId) ?? []), e]);
                    }
                }
            }
            return chats;
        }

        function cacheChat(session: RealSession, chatId: string, texts: string[]): void {
            session.chatState.cachePayload(chatId, { chatId, title: chatId } as never);
            for (const text of texts) {
                session.chatState.pushContentEvent(chatId, { chatId, role: 'assistant', content: { type: 'text', text } } as never);
            }
        }

        it('shows each transcript once however many times the webview says it is ready', async () => {
            const { session, mainWindow, handler } = setupWorkspace('Running');
            cacheChat(session, 'c1', ['hi', 'there']);
            session.chatState.selectedChatId = 'c1';

            mainWindow.webContents.emit('did-finish-load');
            // React StrictMode (dev) posts webview/ready twice.
            await handler(trusted, { type: 'webview/ready', data: {} });
            await handler(trusted, { type: 'webview/ready', data: {} });

            expect(transcriptsOf(mainWindow).get('c1')).toHaveLength(2);
            // Each replay clears the chat first, as the server's chat/open does.
            const types = serverMessagesOf(mainWindow).map((m) => m.type);
            const first = types.indexOf('chat/cleared');
            expect(types.slice(first, first + 3)).toEqual(['chat/cleared', 'chat/opened', 'chat/batchContentReceived']);
            expect(types.filter((t) => t === 'chat/cleared')).toHaveLength(2);
        });

        it('replays the other workspaces\' opened chats too, the active one setting folder and selection', async () => {
            const a = makeRealSession('ws-a');
            const b = makeRealSession('ws-b');
            cacheChat(a, 'a1', ['in a']);
            cacheChat(b, 'b1', ['in b', 'more b']);
            a.chatState.selectedChatId = 'a1';
            b.chatState.selectedChatId = 'b1';
            const sessionManager = makeFakeSessionManager([a, b]);
            sessionManager.activeSessionId = 'ws-a';
            const mainWindow = makeFakeMainWindow(1);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            createBridge(mainWindow as any, sessionManager as any);

            await ipcHandlers.get('webview-message')!(trusted, { type: 'webview/ready', data: {} });

            const transcripts = transcriptsOf(mainWindow);
            expect(transcripts.get('a1')).toHaveLength(1);
            expect(transcripts.get('b1')).toHaveLength(2);
            const msgs = serverMessagesOf(mainWindow);
            expect(msgs.filter((m) => m.type === 'chat/selectChat')).toEqual([{ type: 'chat/selectChat', data: 'a1' }]);
            const folders = msgs.filter((m) => m.type === 'server/setWorkspaceFolders').map((m) => m.data);
            expect(folders.length).toBeGreaterThan(0);
            expect(folders.every((f) => JSON.stringify(f) === JSON.stringify([a.workspaceFolder]))).toBe(true);
        });
    });
});
