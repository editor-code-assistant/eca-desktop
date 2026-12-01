import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

vi.mock('electron', () => ({
    Notification: Object.assign(vi.fn(), { isSupported: () => false }),
    BrowserWindow: vi.fn(),
}));

import type { AppNotification, SystemNotificationOptions } from '../notifications';
import { NotificationCenter, systemText } from '../notifications';

// ── Harness ──

function setup(opts: { focused?: boolean; prefs?: Record<string, unknown>; systemShown?: boolean } = {}) {
    const sessionManager = new EventEmitter() as EventEmitter & { getSession: (id: string) => unknown };
    const titles: Record<string, string> = { c1: 'Fix the flaky test', c2: '' };
    const session = {
        id: 'ws1',
        workspaceFolder: { name: 'eca-desktop', uri: 'file:///w/eca-desktop' },
        chatState: { getEntry: (id: string) => (id in titles ? { id, title: titles[id] } : undefined) },
    };
    sessionManager.getSession = (id: string) => (id === 'ws1' ? session : undefined);
    const send = vi.fn();
    const mainWindow = {
        isDestroyed: () => false,
        isMinimized: () => false,
        restore: vi.fn(),
        show: vi.fn(),
        focus: vi.fn(),
        webContents: { send },
    };
    const system: SystemNotificationOptions[] = [];
    let focused = opts.focused ?? true;
    new NotificationCenter({
        mainWindow: mainWindow as never,
        preferencesStore: { get: () => ({ schemaVersion: 1, ...opts.prefs }) } as never,
        sessionManager: sessionManager as never,
        isFocused: () => focused,
        showSystemNotification: (o) => {
            system.push(o);
            return opts.systemShown ?? true;
        },
    });
    return {
        sessionManager, send, system, mainWindow,
        setFocused: (f: boolean) => { focused = f; },
    };
}

const toasts = (send: ReturnType<typeof vi.fn>): AppNotification[] =>
    send.mock.calls.filter(([channel]) => channel === 'app-notification').map(([, n]) => n as AppNotification);

describe('NotificationCenter', () => {
    beforeEach(() => vi.clearAllMocks());

    it('toasts a chat that finished while the user looked elsewhere', () => {
        const { sessionManager, send, system } = setup();
        sessionManager.emit('chat-finished', { sessionId: 'ws1', chatId: 'c1', viewing: false });
        expect(toasts(send)).toEqual([{
            kind: 'finished', workspaceId: 'ws1', workspaceName: 'eca-desktop', chatId: 'c1', chatTitle: 'Fix the flaky test',
        }]);
        expect(system).toHaveLength(0);
    });

    it('stays quiet when the user is looking at that chat', () => {
        const { sessionManager, send, system } = setup();
        sessionManager.emit('chat-finished', { sessionId: 'ws1', chatId: 'c1', viewing: true });
        sessionManager.emit('approval-needed', { sessionId: 'ws1', chatId: 'c1', viewing: true });
        expect(send).not.toHaveBeenCalled();
        expect(system).toHaveLength(0);
    });

    it('uses an OS notification while the window is in the background — even for the selected chat', () => {
        const { sessionManager, send, system, mainWindow } = setup({ focused: false });
        sessionManager.emit('approval-needed', { sessionId: 'ws1', chatId: 'c1', viewing: true, detail: 'run npm test' });
        expect(toasts(send)).toHaveLength(0);
        expect(system).toHaveLength(1);
        expect(system[0]).toMatchObject({
            title: 'ECA needs your approval',
            body: 'Fix the flaky test · eca-desktop — run npm test',
        });

        // Clicking it brings the window back on the chat.
        system[0].onClick();
        expect(mainWindow.show).toHaveBeenCalled();
        expect(mainWindow.focus).toHaveBeenCalled();
        expect(send).toHaveBeenCalledWith('notification-click', expect.objectContaining({ kind: 'approval', chatId: 'c1' }));
    });

    it('falls back to a toast when OS notifications are off or unavailable', () => {
        const off = setup({ focused: false, prefs: { systemNotifications: false } });
        off.sessionManager.emit('chat-finished', { sessionId: 'ws1', chatId: 'c2', viewing: false });
        expect(off.system).toHaveLength(0);
        expect(toasts(off.send)).toEqual([expect.objectContaining({ kind: 'finished', chatTitle: 'New chat' })]);

        const unsupported = setup({ focused: false, systemShown: false });
        unsupported.sessionManager.emit('chat-finished', { sessionId: 'ws1', chatId: 'c1', viewing: false });
        expect(unsupported.system).toHaveLength(1);
        expect(toasts(unsupported.send)).toHaveLength(1);

        // Shown, then reported as failed by the OS.
        const failing = setup({ focused: false });
        failing.sessionManager.emit('chat-finished', { sessionId: 'ws1', chatId: 'c1', viewing: false });
        expect(toasts(failing.send)).toHaveLength(0);
        failing.system[0].onFailed?.();
        expect(toasts(failing.send)).toEqual([expect.objectContaining({ kind: 'finished', chatId: 'c1' })]);
    });

    it('respects the per-kind switches, but always reports crashes', () => {
        const { sessionManager, send } = setup({ prefs: { notifyFinished: false, notifyApproval: false } });
        sessionManager.emit('chat-finished', { sessionId: 'ws1', chatId: 'c1', viewing: false });
        sessionManager.emit('approval-needed', { sessionId: 'ws1', chatId: 'c1', viewing: false });
        expect(toasts(send)).toHaveLength(0);

        sessionManager.emit('server-crashed', { sessionId: 'ws1', error: 'ECA server stopped unexpectedly (exit code 1)\nboom' });
        expect(toasts(send)).toEqual([{
            kind: 'crashed', workspaceId: 'ws1', workspaceName: 'eca-desktop', detail: 'ECA server stopped unexpectedly (exit code 1)',
        }]);
    });

    it('toasts what the server asks to show ($/showMessage), by level, also in the background', () => {
        const { sessionManager, send, system } = setup({ focused: false });
        sessionManager.emit('server-message', { sessionId: 'ws1', level: 'error', message: '  Invalid config.json: unexpected token  ' });
        sessionManager.emit('server-message', { sessionId: 'ws1', level: 'warn', message: 'Unknown config key "modle"' });
        sessionManager.emit('server-message', { sessionId: 'ws1', level: 'whatever', message: 'Hello' });
        expect(system).toHaveLength(0);
        expect(toasts(send)).toEqual([
            { kind: 'message', workspaceId: 'ws1', workspaceName: 'eca-desktop', level: 'error', detail: 'Invalid config.json: unexpected token' },
            { kind: 'message', workspaceId: 'ws1', workspaceName: 'eca-desktop', level: 'warning', detail: 'Unknown config key "modle"' },
            { kind: 'message', workspaceId: 'ws1', workspaceName: 'eca-desktop', level: 'info', detail: 'Hello' },
        ]);
    });

    it('holds a toast until the page that shows it has loaded (startup config errors)', () => {
        const { sessionManager, send, mainWindow } = setup();
        const loaded: Array<() => void> = [];
        Object.assign(mainWindow.webContents, {
            isLoading: () => loaded.length === 0,
            once: (event: string, cb: () => void) => { if (event === 'did-finish-load') loaded.push(cb); },
        });
        sessionManager.emit('server-message', { sessionId: 'ws1', level: 'error', message: 'Invalid config.json' });
        expect(toasts(send)).toHaveLength(0);
        loaded.forEach((cb) => cb());
        expect(toasts(send)).toEqual([expect.objectContaining({ kind: 'message', detail: 'Invalid config.json' })]);
    });

    it('does not repeat the same server message right away, nor show empty ones', () => {
        const { sessionManager, send } = setup();
        sessionManager.emit('server-message', { sessionId: 'ws1', level: 'warning', message: 'Module foo failed' });
        sessionManager.emit('server-message', { sessionId: 'ws1', level: 'warning', message: 'Module foo failed' });
        sessionManager.emit('server-message', { sessionId: 'ws1', level: 'warning', message: '   ' });
        sessionManager.emit('server-message', { sessionId: 'nope', level: 'warning', message: 'Module foo failed' });
        expect(toasts(send)).toHaveLength(1);
    });

    it('ignores events of workspaces that are gone', () => {
        const { sessionManager, send } = setup();
        sessionManager.emit('chat-finished', { sessionId: 'nope', chatId: 'c1', viewing: false });
        sessionManager.emit('server-crashed', { sessionId: 'nope' });
        expect(send).not.toHaveBeenCalled();
    });
});

describe('systemText', () => {
    it('words each kind', () => {
        const base = { workspaceId: 'ws1', workspaceName: 'eca' };
        expect(systemText({ ...base, kind: 'finished', chatTitle: 'Refactor' })).toEqual({ title: 'Refactor', body: 'Done in eca.' });
        expect(systemText({ ...base, kind: 'crashed' }).title).toBe('eca: the ECA server stopped');
        expect(systemText({ ...base, kind: 'finished', chatTitle: 'x'.repeat(200) }).title).toHaveLength(80);
    });
});
