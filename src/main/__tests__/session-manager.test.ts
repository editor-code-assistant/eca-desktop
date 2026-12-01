import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Mocks ──
//
// SessionManager does `new EcaServer(...)` internally; stub it so we
// don't pull in child_process / rpc transitively.

const stopMock = vi.fn();

vi.mock('../server', () => {
    class EcaServer {
        status = 'Stopped';
        connection = null;
        lastError: string | null = null;
        serverVersion: string | null = null;
        onLog: (msg: string) => void = () => {};
        onStatusChanged: (s: string) => void = () => {};
        onConnectionReady: () => void = () => {};
        stop = stopMock;
        getStartupProgress = () => ({ label: 'Starting ECA server', n: 0, total: 0 });
    }
    return {
        EcaServer,
        EcaServerStatus: {
            Stopped: 'Stopped',
            Starting: 'Starting',
            Initializing: 'Initializing',
            Running: 'Running',
            Failed: 'Failed',
        },
    };
});

// LogStore singleton is touched inside createSession. Route it to a
// no-op so we don't try to init the real Electron-dependent singleton.
vi.mock('../log-store', () => ({
    getLogStore: () => ({ append: vi.fn() }),
}));

vi.mock('electron', () => ({
    BrowserWindow: vi.fn(),
}));

import { SessionManager } from '../session-manager';
import type { WorkspaceFolder } from '../protocol';

const folder: WorkspaceFolder = { name: 'demo', uri: 'file:///tmp/demo' };

describe('SessionManager', () => {
    let mgr: SessionManager;

    beforeEach(() => {
        stopMock.mockReset();
        stopMock.mockResolvedValue(undefined);
        mgr = new SessionManager();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    describe('createSession', () => {
        it('emits session-created and stores the session by id', () => {
            const listener = vi.fn();
            mgr.on('session-created', listener);

            const session = mgr.createSession(folder);

            expect(session.id).toMatch(/^[0-9a-f-]{36}$/);
            expect(session.workspaceFolder).toEqual(folder);
            expect(listener).toHaveBeenCalledOnce();
            expect(listener.mock.calls[0][0]).toBe(session);
            expect(mgr.getSession(session.id)).toBe(session);
        });

        it('assigns distinct UUIDs to each session', () => {
            const a = mgr.createSession(folder);
            const b = mgr.createSession({ name: 'other', uri: 'file:///tmp/o' });
            expect(a.id).not.toBe(b.id);
            expect(mgr.getAllSessions()).toHaveLength(2);
        });
    });

    describe('activeSessionId', () => {
        it('is null initially', () => {
            expect(mgr.activeSessionId).toBeNull();
            expect(mgr.getActiveSession()).toBeUndefined();
        });

        it('get/set round-trips and drives getActiveSession', () => {
            const s = mgr.createSession(folder);
            mgr.activeSessionId = s.id;
            expect(mgr.activeSessionId).toBe(s.id);
            expect(mgr.getActiveSession()).toBe(s);
        });
    });

    describe('getSessionForChat', () => {
        it('finds the session whose chat state contains the id', () => {
            const s1 = mgr.createSession(folder);
            const s2 = mgr.createSession({ name: 'other', uri: 'file:///o' });

            s1.chatState.addOrUpdateEntry('chat-in-s1', { title: 't' });
            s2.chatState.addOrUpdateEntry('chat-in-s2', { title: 't' });

            expect(mgr.getSessionForChat('chat-in-s1')).toBe(s1);
            expect(mgr.getSessionForChat('chat-in-s2')).toBe(s2);
            expect(mgr.getSessionForChat('nope')).toBeUndefined();
        });

        it('finds a side question, which has no sidebar entry', () => {
            mgr.createSession(folder);
            const s2 = mgr.createSession({ name: 'other', uri: 'file:///o' });
            s2.chatState.markAside('aside-1');
            expect(mgr.getSessionForChat('aside-1')).toBe(s2);
        });
    });

    describe('removeSession', () => {
        it('awaits ecaServer.stop() before removing (fake-timer advance)', async () => {
            vi.useFakeTimers();

            let resolveStop!: () => void;
            stopMock.mockImplementation(
                () => new Promise<void>((resolve) => { resolveStop = resolve; }),
            );

            const s = mgr.createSession(folder);
            const removeP = mgr.removeSession(s.id);

            // Microtask for the await, but stop hasn't resolved yet:
            await Promise.resolve();
            expect(mgr.getSession(s.id)).toBe(s);

            resolveStop();
            await removeP;

            expect(mgr.getSession(s.id)).toBeUndefined();
            expect(stopMock).toHaveBeenCalledOnce();
        });

        it('still removes the session and emits session-removed when stop() rejects', async () => {
            stopMock.mockRejectedValue(new Error('server hung'));
            const listener = vi.fn();
            mgr.on('session-removed', listener);

            // Swallow the expected console.error from SessionManager.
            const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

            const s = mgr.createSession(folder);
            await mgr.removeSession(s.id);

            expect(mgr.getSession(s.id)).toBeUndefined();
            expect(listener).toHaveBeenCalledWith(s.id);
            errSpy.mockRestore();
        });

        it('falls activeSessionId over to a remaining session', async () => {
            const s1 = mgr.createSession(folder);
            const s2 = mgr.createSession({ name: 'other', uri: 'file:///o' });
            mgr.activeSessionId = s1.id;

            await mgr.removeSession(s1.id);

            expect(mgr.activeSessionId).toBe(s2.id);
        });

        it('sets activeSessionId to null when removing the last session', async () => {
            const s = mgr.createSession(folder);
            mgr.activeSessionId = s.id;

            await mgr.removeSession(s.id);

            expect(mgr.activeSessionId).toBeNull();
        });

        it('is a no-op when the id is unknown', async () => {
            const listener = vi.fn();
            mgr.on('session-removed', listener);
            await mgr.removeSession('nope');
            expect(listener).not.toHaveBeenCalled();
            expect(stopMock).not.toHaveBeenCalled();
        });
    });

    describe('getSessionInfoList', () => {
        it('summarizes every session with status and active id', () => {
            const s = mgr.createSession(folder);
            mgr.activeSessionId = s.id;
            const info = mgr.getSessionInfoList();
            expect(info.activeSessionId).toBe(s.id);
            expect(info.sessions).toHaveLength(1);
            expect(info.sessions[0]).toMatchObject({
                id: s.id,
                workspaceFolder: folder,
                status: 'Stopped',
            });
        });
    });

    describe('workspaces', () => {
        it('createSession keeps lastActive / expanded and tags chats with the session id', () => {
            const s = mgr.createSession(folder, { lastActive: 123, expanded: false });
            expect(s.lastActive).toBe(123);
            expect(s.expanded).toBe(false);
            s.chatState.addOrUpdateEntry('c', { title: 'C' });
            expect(s.chatState.getChatListUpdate().entries[0].workspaceId).toBe(s.id);
        });

        it('findSessionByUri finds a session by its folder uri', () => {
            const s = mgr.createSession(folder);
            expect(mgr.findSessionByUri(folder.uri)).toBe(s);
            expect(mgr.findSessionByUri('file:///elsewhere')).toBeUndefined();
        });

        it('moveSession reorders sessions (clamped)', () => {
            const a = mgr.createSession({ name: 'a', uri: 'file:///a' });
            const b = mgr.createSession({ name: 'b', uri: 'file:///b' });
            const c = mgr.createSession({ name: 'c', uri: 'file:///c' });
            mgr.moveSession(c.id, 0);
            expect(mgr.getAllSessions()).toEqual([c, a, b]);
            mgr.moveSession(c.id, 10);
            expect(mgr.getAllSessions()).toEqual([a, b, c]);
        });

        it('getSessionForChat still finds a chat hidden while its delete is pending', () => {
            const s = mgr.createSession(folder);
            s.chatState.addOrUpdateEntry('c', { title: 'C' });
            s.chatState.hide('c');
            expect(mgr.getSessionForChat('c')).toBe(s);
        });

        it('getWorkspaceInfoList maps server statuses to sidebar states', () => {
            const sleeping = mgr.createSession({ name: 'zzz', uri: 'file:///zzz' });
            const starting = mgr.createSession({ name: 'up', uri: 'file:///up' });
            const failed = mgr.createSession({ name: 'bad', uri: 'file:///bad' });
            const running = mgr.createSession({ name: 'ok', uri: 'file:///ok' });
            (starting.ecaServer as unknown as { status: string }).status = 'Initializing';
            Object.assign(failed.ecaServer, { status: 'Failed', lastError: 'Invalid config\nline 12' });
            Object.assign(running.ecaServer, { status: 'Running', serverVersion: '0.180.2' });
            mgr.activeSessionId = running.id;

            const { workspaces, activeWorkspaceId } = mgr.getWorkspaceInfoList();
            expect(activeWorkspaceId).toBe(running.id);
            const byName = Object.fromEntries(workspaces.map((w) => [w.name, w]));
            expect(byName.zzz).toMatchObject({ id: sleeping.id, status: 'sleeping', progress: null, error: null });
            expect(byName.up).toMatchObject({ status: 'starting', progress: { label: 'Starting ECA server' } });
            expect(byName.bad).toMatchObject({
                status: 'failed',
                error: { title: 'ECA server failed to start', detail: 'Invalid config\nline 12' },
            });
            expect(byName.ok).toMatchObject({ status: 'running', serverVersion: '0.180.2', uri: 'file:///ok' });
        });

        it('calls a crash after running a crash, not a failed start', () => {
            const s = mgr.createSession(folder);
            Object.assign(s.ecaServer, { status: 'Failed', lastError: 'ECA server stopped unexpectedly (exit code 1)' });
            expect(mgr.getWorkspaceInfoList().workspaces[0].error?.title).toBe('ECA server crashed');
        });
    });

    describe('getAggregatedChatList', () => {
        it('concatenates entries across sessions', () => {
            const s1 = mgr.createSession(folder);
            const s2 = mgr.createSession({ name: 'other', uri: 'file:///o' });
            s1.chatState.addOrUpdateEntry('a', { title: 'A' });
            s2.chatState.addOrUpdateEntry('b', { title: 'B' });

            const out = mgr.getAggregatedChatList();
            const ids = out.entries.map((e) => e.id).sort();
            expect(ids).toEqual(['a', 'b']);
        });
    });
});
