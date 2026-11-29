import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import type * as ConstantsModule from '../constants';

// ── Mocks ──

const ipcHandlers = vi.hoisted(() => new Map<string, (event: unknown, data: unknown) => void>());
const electronMocks = vi.hoisted(() => ({
    showOpenDialog: vi.fn(),
    openPath: vi.fn(async () => ''),
    writeText: vi.fn(),
}));

vi.mock('electron', () => ({
    ipcMain: {
        on: (channel: string, handler: (event: unknown, data: unknown) => void) => {
            ipcHandlers.set(channel, handler);
        },
    },
    dialog: { showOpenDialog: electronMocks.showOpenDialog },
    shell: { openPath: electronMocks.openPath },
    clipboard: { writeText: electronMocks.writeText },
    BrowserWindow: vi.fn(),
}));

// EcaServer stand-in: start/stop flip the status synchronously like the
// real one does for Starting, and notify the status listener.
vi.mock('../server', () => {
    const EcaServerStatus = {
        Stopped: 'Stopped',
        Starting: 'Starting',
        Initializing: 'Initializing',
        Running: 'Running',
        Failed: 'Failed',
    };
    class EcaServer {
        status = 'Stopped';
        connection = null;
        isStopping = false;
        hasPendingRestart = false;
        lastError: string | null = null;
        serverVersion: string | null = null;
        onLog: (msg: string) => void = () => {};
        onStatusChanged: (s: string) => void = () => {};
        onConnectionReady: () => void = () => {};
        onProgress: () => void = () => {};
        start = vi.fn(async () => {
            this.status = 'Running';
            this.onStatusChanged('Running');
        });
        stop = vi.fn(async () => {
            this.status = 'Stopped';
            this.onStatusChanged('Stopped');
        });
        resetRestartAttempts = vi.fn();
        getStartupProgress = () => null;
    }
    return { EcaServer, EcaServerStatus };
});

vi.mock('../log-store', () => ({
    getLogStore: () => ({ append: vi.fn() }),
}));

const openGlobalConfig = vi.hoisted(() => vi.fn());
vi.mock('../editor-actions', () => ({ openGlobalConfig }));

let tmpDir: string;
vi.mock('../constants', async () => {
    const actual = await vi.importActual<typeof ConstantsModule>('../constants');
    return { ...actual, getDataDir: () => tmpDir };
});

import { ChatCache } from '../chat-cache';
import { PreferencesStore } from '../preferences-store';
import type { Session } from '../session-manager';
import { SessionManager } from '../session-manager';
import { SessionStore } from '../session-store';
import { WorkspaceController } from '../workspaces';

// ── Harness ──

// Real folders (created under tmpDir before each test): adding a
// workspace checks that its folder exists.
const A = { name: 'a', uri: '' };
const B = { name: 'b', uri: '' };
const C = { name: 'c', uri: '' };
const folderOf = (w: { name: string }) => path.join(tmpDir, 'work', w.name);

function makeMainWindow() {
    return {
        isDestroyed: () => false,
        webContents: Object.assign(new EventEmitter(), { id: 1, send: vi.fn() }),
    };
}

function setup(opts: { prefs?: Record<string, unknown> } = {}) {
    const sessionManager = new SessionManager();
    const sessionStore = new SessionStore();
    const preferencesStore = new PreferencesStore();
    if (opts.prefs) preferencesStore.set(opts.prefs);
    const chatCache = new ChatCache();
    const mainWindow = makeMainWindow();
    // The real bridge asks for a wake when a sleeping workspace gets a
    // chat selected / a new chat; mimic that.
    const requestWake = (s: Session) => {
        if (s.ecaServer.status === 'Stopped') sessionManager.emit('wake-requested', s.id);
    };
    const bridge = {
        attachSession: vi.fn(),
        registerServerNotifications: vi.fn(),
        selectChat: vi.fn((s: Session, chatId: string) => {
            sessionManager.activeSessionId = s.id;
            s.chatState.selectedChatId = chatId;
            requestWake(s);
        }),
        newChatIn: vi.fn((s: Session | undefined) => {
            if (!s) return;
            sessionManager.activeSessionId = s.id;
            s.chatState.addPendingNewChat();
            requestWake(s);
        }),
        hidePendingDeletes: vi.fn(),
        loadSessionChats: vi.fn(async () => {}),
        sendSessionListUpdate: vi.fn(),
        sendChatListUpdate: vi.fn(),
        sendWorkspaceListUpdate: vi.fn(),
        flushPendingDeletes: vi.fn(),
        flushChatCache: vi.fn(),
        dropQueuedMessages: vi.fn(),
        hasRunningJobs: vi.fn((_id: string) => false),
    };
    const controller = new WorkspaceController({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        mainWindow: mainWindow as any,
        sessionManager,
        sessionStore,
        preferencesStore,
        chatCache,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        bridge: bridge as any,
    });
    return { controller, sessionManager, sessionStore, preferencesStore, chatCache, bridge, mainWindow };
}

function setRunning(s: Session, lastActive: number): void {
    (s.ecaServer as unknown as { status: string }).status = 'Running';
    s.lastActive = lastActive;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eca-workspaces-test-'));
    for (const w of [A, B, C]) {
        fs.mkdirSync(folderOf(w), { recursive: true });
        w.uri = pathToFileURL(folderOf(w)).href;
    }
    ipcHandlers.clear();
    electronMocks.showOpenDialog.mockReset();
});

afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ── Tests ──

describe('WorkspaceController', () => {
    describe('restore', () => {
        function persistSidebar() {
            const store = new SessionStore();
            [A, B, C].forEach((w) => store.addWorkspace(w));
            store.updateWorkspace(B.uri, { lastChatId: 'b-2', expanded: false });
            store.setLastActiveUri(B.uri);
            const cache = new ChatCache();
            cache.set(B.uri, [
                { id: 'b-1', title: 'First', updatedAt: 2 },
                { id: 'b-2', title: 'Second', updatedAt: 1 },
            ]);
            cache.flush();
        }

        it('brings every workspace back asleep with its cached chats and wakes the active one on its last chat', async () => {
            persistSidebar();
            const { controller, sessionManager, bridge } = setup();

            controller.restore();
            await flush();

            const sessions = sessionManager.getAllSessions();
            expect(sessions.map((s) => s.workspaceFolder.name)).toEqual(['a', 'b', 'c']);
            const [a, b, c] = sessions;
            expect(b.expanded).toBe(false);
            expect(b.chatState.getChatListUpdate().entries.map((e) => e.id)).toEqual(['b-1', 'b-2']);
            expect(bridge.selectChat).toHaveBeenCalledWith(b, 'b-2');
            expect(sessionManager.activeSessionId).toBe(b.id);
            expect(b.ecaServer.start).toHaveBeenCalledOnce();
            expect(a.ecaServer.start).not.toHaveBeenCalled();
            expect(c.ecaServer.start).not.toHaveBeenCalled();
            expect(bridge.attachSession).toHaveBeenCalledTimes(3);
        });

        it('opens a new chat instead with startupRestore=restore-new', async () => {
            persistSidebar();
            const { controller, sessionManager, bridge } = setup({ prefs: { startupRestore: 'restore-new' } });

            controller.restore();
            await flush();

            const b = sessionManager.findSessionByUri(B.uri)!;
            expect(bridge.newChatIn).toHaveBeenCalledWith(b);
            expect(bridge.selectChat).not.toHaveBeenCalled();
            expect(b.ecaServer.start).toHaveBeenCalledOnce();
        });

        it('starts empty (and forgets the sidebar) with startupRestore=empty', () => {
            persistSidebar();
            const { controller, sessionManager, sessionStore } = setup({ prefs: { startupRestore: 'empty' } });

            controller.restore();

            expect(sessionManager.getAllSessions()).toEqual([]);
            expect(sessionStore.getWorkspaces()).toEqual([]);
        });
    });

    describe('add / activate / remove', () => {
        it('adds a folder: persisted, in recents, awake on a new chat', async () => {
            const { controller, sessionManager, sessionStore, bridge } = setup();

            const s = await controller.add(A.uri);
            await flush();

            expect(s?.workspaceFolder).toEqual(A);
            expect(sessionStore.getWorkspaces().map((w) => w.uri)).toEqual([A.uri]);
            expect(sessionStore.getRecents().map((r) => r.uri)).toEqual([A.uri]);
            expect(bridge.newChatIn).toHaveBeenCalledWith(s);
            expect(sessionManager.activeSessionId).toBe(s!.id);
            expect(s!.ecaServer.start).toHaveBeenCalledOnce();
            expect(bridge.loadSessionChats).toHaveBeenCalledWith(s);
        });

        it('adding a folder already in the sidebar just activates it', async () => {
            const { controller, sessionManager } = setup();
            const first = await controller.add(A.uri);
            const again = await controller.add(A.uri);
            expect(again).toBe(first);
            expect(sessionManager.getAllSessions()).toHaveLength(1);
        });

        it('refuses a folder that does not exist, and tells the renderer why', async () => {
            const { controller, sessionManager, mainWindow } = setup();
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const missing = path.join(tmpDir, 'gone');

            expect(await controller.add(pathToFileURL(missing).href)).toBeUndefined();

            expect(sessionManager.getAllSessions()).toHaveLength(0);
            expect(mainWindow.webContents.send).toHaveBeenCalledWith('workspace-event', {
                type: 'add-failed', path: missing, reason: 'not-found',
            });
            warn.mockRestore();
        });

        it('ignores relative paths', async () => {
            const { controller, sessionManager } = setup();
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            expect(await controller.add('work/a')).toBeUndefined();
            expect(sessionManager.getAllSessions()).toHaveLength(0);
            warn.mockRestore();
        });

        it('normalizes paths: a trailing separator or a dropped file means the same folder', async () => {
            const { controller, sessionManager } = setup();
            const first = await controller.add(folderOf(A) + path.sep);
            fs.writeFileSync(path.join(folderOf(A), 'notes.md'), '');
            const again = await controller.add(path.join(folderOf(A), 'notes.md'));

            expect(first?.workspaceFolder.uri).toBe(A.uri);
            expect(again).toBe(first);
            expect(sessionManager.getAllSessions()).toHaveLength(1);
        });

        it('uses the folder picker when no uri is given, and does nothing when cancelled', async () => {
            const { controller, sessionManager } = setup();
            electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
            expect(await controller.add()).toBeUndefined();
            expect(sessionManager.getAllSessions()).toHaveLength(0);

            electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [path.join(tmpDir, 'proj')] });
            const s = await controller.add();
            expect(s?.workspaceFolder.name).toBe('proj');
        });

        it('activate reopens the selected chat, or a new chat', async () => {
            const { controller, bridge } = setup();
            const s = (await controller.add(A.uri))!;
            s.chatState.addOrUpdateEntry('c1', { title: 'One' });
            s.chatState.removePendingChat();
            s.chatState.selectedChatId = 'c1';

            controller.activate(s.id);
            expect(bridge.selectChat).toHaveBeenLastCalledWith(s, 'c1');

            s.chatState.selectedChatId = null;
            controller.activate(s.id);
            expect(bridge.newChatIn).toHaveBeenLastCalledWith(s);
        });

        it('remove stops the server, forgets the workspace, keeps its chats cached and activates the next', async () => {
            const { controller, sessionManager, sessionStore, chatCache } = setup();
            const a = (await controller.add(A.uri))!;
            const b = (await controller.add(B.uri))!;
            b.chatState.addOrUpdateEntry('b1', { title: 'B one' });

            await controller.remove(b.id);

            expect(b.ecaServer.stop).toHaveBeenCalled();
            expect(sessionManager.getAllSessions()).toEqual([a]);
            expect(sessionStore.getWorkspaces().map((w) => w.uri)).toEqual([A.uri]);
            expect(sessionStore.getRecents().map((r) => r.uri)).toContain(B.uri);
            expect(chatCache.count(B.uri)).toBe(1);
            expect(sessionManager.activeSessionId).toBe(a.id);
        });

        it('removing the active workspace shows the most recently used awake one, without waking another', async () => {
            const { controller, sessionManager } = setup();
            const a = (await controller.add(A.uri))!;
            const b = (await controller.add(B.uri))!;
            const c = (await controller.add(C.uri))!;
            await controller.sleep(b.id);
            a.lastActive = 100;
            b.lastActive = 300; // more recent, but asleep
            sessionManager.activeSessionId = c.id;

            await controller.remove(c.id);

            expect(sessionManager.activeSessionId).toBe(a.id);
            expect(b.ecaServer.status).toBe('Stopped');
        });
    });

    describe('sleep / wake / restart', () => {
        it('sleep stops the server but keeps the workspace and its chats', async () => {
            const { controller, sessionManager } = setup();
            const s = (await controller.add(A.uri))!;
            s.chatState.addOrUpdateEntry('c1', { title: 'One' });

            await controller.sleep(s.id);

            expect(s.ecaServer.status).toBe('Stopped');
            expect(sessionManager.getSession(s.id)).toBe(s);
            expect(s.chatState.hasEntry('c1')).toBe(true);
        });

        it('restart stops then starts again with a fresh restart budget', async () => {
            const { controller } = setup();
            const s = (await controller.add(A.uri))!;
            await controller.restart(s.id);
            expect(s.ecaServer.stop).toHaveBeenCalledOnce();
            expect(s.ecaServer.start).toHaveBeenCalledTimes(2);
            expect(s.ecaServer.resetRestartAttempts).toHaveBeenCalled();
        });

        it('wake is a no-op for an awake workspace', async () => {
            const { controller } = setup();
            const s = (await controller.add(A.uri))!;
            await controller.wake(s.id);
            expect(s.ecaServer.start).toHaveBeenCalledOnce();
        });

        it('waking counts as activity, so auto-sleep leaves a just-woken workspace alone', async () => {
            const { controller } = setup({ prefs: { autoSleepMinutes: 30 } });
            const a = (await controller.add(A.uri))!;
            await controller.add(B.uri); // the active one
            await controller.sleep(a.id);
            a.lastActive = 0; // last used long ago

            await controller.wake(a.id);

            expect(a.lastActive).toBeGreaterThan(Date.now() - 60_000);
            expect(controller.autoSleepTick()).toEqual([]);
        });

        it('a wake requested while the workspace stops starts it again once it is down', async () => {
            const { controller } = setup();
            const s = (await controller.add(A.uri))!;
            const server = s.ecaServer as unknown as {
                isStopping: boolean;
                status: string;
                stop: ReturnType<typeof vi.fn>;
                start: ReturnType<typeof vi.fn>;
            };
            let finishStop!: () => void;
            server.stop.mockImplementationOnce(() => new Promise<void>((resolve) => {
                server.isStopping = true;
                finishStop = () => {
                    server.isStopping = false;
                    server.status = 'Stopped';
                    resolve();
                };
            }));

            const sleeping = controller.sleep(s.id);
            await controller.wake(s.id); // deferred: still shutting down
            expect(server.start).toHaveBeenCalledOnce(); // add()'s start only

            finishStop();
            await sleeping;
            expect(server.start).toHaveBeenCalledTimes(2);
        });

        it('sleep forgets messages still queued for the server', async () => {
            const { controller, bridge } = setup();
            const s = (await controller.add(A.uri))!;
            await controller.sleep(s.id);
            expect(bridge.dropQueuedMessages).toHaveBeenCalledWith(s.id);
        });
    });

    describe('awake cap', () => {
        it('waking one more than the cap puts the least recently used idle background workspace to sleep', async () => {
            const { controller, sessionManager } = setup({ prefs: { maxAwakeWorkspaces: 2 } });
            const a = sessionManager.createSession(A);
            const b = sessionManager.createSession(B);
            const c = sessionManager.createSession(C);
            setRunning(a, 100);
            setRunning(b, 200);
            sessionManager.activeSessionId = c.id;

            expect(controller.enforceAwakeLimit(c)).toEqual([a.id]);
            await flush();
            expect(a.ecaServer.stop).toHaveBeenCalled();
            expect(b.ecaServer.stop).not.toHaveBeenCalled();
        });

        it('never puts the active or a busy workspace to sleep', () => {
            const { controller, sessionManager } = setup({ prefs: { maxAwakeWorkspaces: 1 } });
            const a = sessionManager.createSession(A);
            const b = sessionManager.createSession(B);
            const c = sessionManager.createSession(C);
            setRunning(a, 100);
            setRunning(b, 200);
            a.chatState.addOrUpdateEntry('x', { title: 'X', status: 'running' });
            sessionManager.activeSessionId = b.id;

            expect(controller.enforceAwakeLimit(c)).toEqual([]);
        });

        it('is disabled with maxAwakeWorkspaces=0', () => {
            const { controller, sessionManager } = setup({ prefs: { maxAwakeWorkspaces: 0 } });
            const a = sessionManager.createSession(A);
            const b = sessionManager.createSession(B);
            setRunning(a, 1);
            expect(controller.enforceAwakeLimit(b)).toEqual([]);
        });
    });

    describe('auto-sleep', () => {
        it('sleeps background workspaces idle for longer than the preference, and tells the renderer', async () => {
            const { controller, sessionManager, mainWindow } = setup({ prefs: { autoSleepMinutes: 30 } });
            const now = 10 * 60 * 60_000;
            const idle = sessionManager.createSession(A);
            const recent = sessionManager.createSession(B);
            const active = sessionManager.createSession(C);
            setRunning(idle, now - 31 * 60_000);
            setRunning(recent, now - 5 * 60_000);
            setRunning(active, now - 120 * 60_000);
            sessionManager.activeSessionId = active.id;

            expect(controller.autoSleepTick(now)).toEqual([idle.id]);
            await flush();
            expect(idle.ecaServer.status).toBe('Stopped');
            expect(mainWindow.webContents.send).toHaveBeenCalledWith('workspace-event', {
                type: 'auto-slept', workspaceId: idle.id, name: 'a', reason: 'idle',
            });
        });

        it('spares workspaces running background jobs', () => {
            const { controller, sessionManager, bridge } = setup({ prefs: { autoSleepMinutes: 30 } });
            const a = sessionManager.createSession(A);
            const active = sessionManager.createSession(B);
            setRunning(a, 0);
            sessionManager.activeSessionId = active.id;
            bridge.hasRunningJobs.mockImplementation((id: string) => id === a.id);

            expect(controller.autoSleepTick(10 * 60 * 60_000)).toEqual([]);
        });

        it('is disabled with autoSleepMinutes=0', () => {
            const { controller, sessionManager } = setup({ prefs: { autoSleepMinutes: 0 } });
            const s = sessionManager.createSession(A);
            setRunning(s, 0);
            expect(controller.autoSleepTick(Date.now())).toEqual([]);
        });
    });

    describe('persistence', () => {
        it('persistNow saves selection, activity, expansion and the active workspace', async () => {
            const { controller, sessionManager } = setup();
            const a = (await controller.add(A.uri))!;
            const b = (await controller.add(B.uri))!;
            a.chatState.addOrUpdateEntry('a1', { title: 'A1' });
            a.chatState.selectedChatId = 'a1';
            a.lastActive = 1234;
            b.expanded = false;
            sessionManager.activeSessionId = a.id;

            controller.persistNow();

            const fresh = new SessionStore();
            expect(fresh.getWorkspace(A.uri)).toMatchObject({ lastChatId: 'a1', lastActive: 1234 });
            // b sits on its new-chat placeholder: nothing to reopen.
            expect(fresh.getWorkspace(B.uri)).toMatchObject({ expanded: false });
            expect(fresh.getWorkspace(B.uri)).not.toHaveProperty('lastChatId');
            expect(fresh.getLastActiveUri()).toBe(A.uri);
        });
    });

    describe('IPC', () => {
        it('handles workspace-* channels from the main window only', async () => {
            const { controller } = setup();
            controller.registerIpc();
            const s = (await controller.add(A.uri))!;
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

            ipcHandlers.get('workspace-sleep')!({ sender: { id: 99 } }, { id: s.id });
            await flush();
            expect(s.ecaServer.stop).not.toHaveBeenCalled();

            ipcHandlers.get('workspace-sleep')!({ sender: { id: 1 } }, { id: s.id });
            await flush();
            expect(s.ecaServer.stop).toHaveBeenCalled();
            warn.mockRestore();
        });

        it('copy-path puts the folder path on the clipboard', async () => {
            const { controller } = setup();
            controller.registerIpc();
            const s = (await controller.add(A.uri))!;
            ipcHandlers.get('workspace-copy-path')!({ sender: { id: 1 } }, { id: s.id });
            expect(electronMocks.writeText).toHaveBeenCalledWith(folderOf(A));
        });

        it('open-config falls back to the global config without a workspace config', async () => {
            const { controller } = setup();
            controller.registerIpc();
            const s = (await controller.add(A.uri))!;
            ipcHandlers.get('workspace-open-config')!({ sender: { id: 1 } }, { id: s.id });
            expect(openGlobalConfig).toHaveBeenCalled();
        });
    });

    describe('recents', () => {
        it('enriches recents with chat counts and whether they are in the sidebar', async () => {
            const { controller, chatCache, sessionStore } = setup();
            sessionStore.addRecent(B);
            chatCache.set(B.uri, [{ id: 'x', title: 'X' }, { id: 'y', title: 'Y' }]);
            await controller.add(A.uri);

            const recents = controller.getRecents();
            expect(recents.find((r) => r.uri === A.uri)).toMatchObject({ inSidebar: true, chatCount: 0 });
            expect(recents.find((r) => r.uri === B.uri)).toMatchObject({ inSidebar: false, chatCount: 2 });
        });
    });
});
