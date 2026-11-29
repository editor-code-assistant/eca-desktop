import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import type * as ConstantsModule from '../constants';

// ── Mocks ──

type Handler = (event: unknown, data?: unknown) => unknown;
const ipcHandlers = vi.hoisted(() => new Map<string, Handler>());

vi.mock('electron', () => ({
    ipcMain: {
        handle: (channel: string, handler: Handler) => {
            ipcHandlers.set(channel, handler);
        },
    },
    BrowserWindow: vi.fn(),
}));

// Only the status enum is used: servers come from the test's factory.
vi.mock('../server', () => ({
    EcaServerStatus: {
        Stopped: 'Stopped',
        Starting: 'Starting',
        Initializing: 'Initializing',
        Running: 'Running',
        Failed: 'Failed',
    },
    EcaServer: vi.fn(),
}));

vi.mock('../log-store', () => ({
    getLogStore: () => ({ append: vi.fn() }),
}));

const openUrl = vi.hoisted(() => vi.fn());
vi.mock('../editor-actions', () => ({ openUrl }));

let tmpDir: string;
vi.mock('../constants', async () => {
    const actual = await vi.importActual<typeof ConstantsModule>('../constants');
    return { ...actual, getDataDir: () => tmpDir };
});

import { OnboardingServer, codeDirsFor, findGitRepos } from '../onboarding';
import { PreferencesStore } from '../preferences-store';

// ── Fakes ──

class FakeConnection {
    notifications = new Map<string, (params: unknown) => void>();
    sendRequest = vi.fn(async (type: { method: string }, params: unknown): Promise<unknown> => ({ method: type.method, params }));
    onNotification(type: { method: string }, handler: (params: unknown) => void): void {
        this.notifications.set(type.method, handler);
    }
}

/** EcaServer stand-in: start() goes Starting → Running (or Failed with `failWith`). */
class FakeServer {
    static failWith: string | null = null;
    initializationOptions?: Record<string, unknown>;
    status = 'Stopped';
    connection: FakeConnection | null = null;
    lastError: string | null = null;
    serverVersion: string | null = null;
    onLog: (msg: string) => void = () => {};
    onStatusChanged: (status: string) => void = () => {};
    onProgress: () => void = () => {};
    onConnectionReady: (conn: FakeConnection) => void = () => {};
    recordInitProgress = vi.fn();
    getStartupProgress = vi.fn(() => (this.status === 'Starting' ? { label: 'Starting ECA server', n: 0, total: 0, phase: 'spawn' } : null));
    start = vi.fn(async (_folders: Array<{ name: string; uri: string }>) => {
        this.setStatus('Starting');
        if (FakeServer.failWith) {
            this.lastError = FakeServer.failWith;
            this.setStatus('Failed');
            throw new Error(FakeServer.failWith);
        }
        this.connection = new FakeConnection();
        this.onConnectionReady(this.connection);
        this.serverVersion = '1.2.3';
        this.setStatus('Running');
    });
    stop = vi.fn(async () => {
        this.setStatus('Stopped');
    });
    private setStatus(status: string): void {
        this.status = status;
        this.onStatusChanged(status);
    }
}

function setup(prefs: Record<string, unknown> = {}) {
    const preferencesStore = new PreferencesStore();
    preferencesStore.set(prefs);
    const send = vi.fn();
    const mainWindow = {
        isDestroyed: () => false,
        webContents: Object.assign(new EventEmitter(), { id: 1, send }),
    };
    const servers: FakeServer[] = [];
    const onboarding = new OnboardingServer(mainWindow as never, preferencesStore, () => {
        const s = new FakeServer();
        servers.push(s);
        return s as never;
    });
    onboarding.registerIpc();
    const invoke = async (channel: string, data?: unknown, senderId = 1): Promise<unknown> => {
        const handler = ipcHandlers.get(channel);
        if (!handler) throw new Error(`no handler for ${channel}`);
        return handler({ sender: { id: senderId } }, data);
    };
    return { onboarding, servers, send, invoke, mainWindow };
}

describe('OnboardingServer', () => {
    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eca-onboarding-'));
        ipcHandlers.clear();
        FakeServer.failWith = null;
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('is idle until started and reports a custom server binary', async () => {
        const { invoke } = setup({ serverBinaryPath: '/opt/eca/bin/eca' });
        expect(await invoke('onboarding:status')).toEqual({
            status: 'idle', progress: null, version: null, error: null, customBinary: '/opt/eca/bin/eca',
        });
    });

    it('starts a bootstrap server in an empty folder of the data dir', async () => {
        const { invoke, servers, send } = setup();
        const status = await invoke('onboarding:start');

        const dir = path.join(tmpDir, 'onboarding');
        expect(fs.statSync(dir).isDirectory()).toBe(true);
        expect(servers).toHaveLength(1);
        expect(servers[0].start).toHaveBeenCalledWith([{ name: 'ECA setup', uri: pathToFileURL(dir).href }]);
        // Only providers are needed: no MCP servers, no user hooks.
        expect(servers[0].initializationOptions).toEqual({
            modules: { 'eca/mcp': { enabled: false }, 'eca/hooks': { enabled: false } },
        });
        expect(status).toMatchObject({ status: 'running', version: '1.2.3', error: null });
        // Every status change is pushed to the renderer, startup progress included.
        expect(send).toHaveBeenCalledWith('onboarding-status', expect.objectContaining({
            status: 'starting', progress: expect.objectContaining({ phase: 'spawn' }),
        }));
        expect(send).toHaveBeenCalledWith('onboarding-status', expect.objectContaining({ status: 'running' }));
    });

    it('answers provider requests with an error until the server runs', async () => {
        const { invoke } = setup();
        expect(await invoke('onboarding:providers')).toEqual({
            error: { code: 'not_running', message: 'The ECA server is not running yet.' },
        });
    });

    it('relays provider requests to the running server', async () => {
        const { invoke } = setup();
        await invoke('onboarding:start');

        expect(await invoke('onboarding:providers')).toEqual({ method: 'providers/list', params: {} });
        expect(await invoke('onboarding:login', { provider: 'anthropic' }))
            .toEqual({ method: 'providers/login', params: { provider: 'anthropic' } });
        expect(await invoke('onboarding:login', { provider: 'anthropic', method: 'api-key' }))
            .toEqual({ method: 'providers/login', params: { provider: 'anthropic', method: 'api-key' } });
        expect(await invoke('onboarding:login-input', { provider: 'openai', data: { 'api-key': 'sk-test' } }))
            .toEqual({ method: 'providers/loginInput', params: { provider: 'openai', data: { 'api-key': 'sk-test' } } });
    });

    it('rejects malformed requests and turns RPC failures into errors', async () => {
        const { invoke, servers } = setup();
        await invoke('onboarding:start');

        expect(await invoke('onboarding:login', {})).toEqual({ error: { code: 'bad_request', message: 'Missing provider' } });
        expect(await invoke('onboarding:login-input', { provider: 'openai' }))
            .toEqual({ error: { code: 'bad_request', message: 'Missing provider' } });

        servers[0].connection!.sendRequest.mockRejectedValueOnce(new Error('boom'));
        expect(await invoke('onboarding:providers')).toEqual({ error: { code: 'rpc_error', message: 'boom' } });
    });

    it('forwards provider updates and init progress from the server', async () => {
        const { invoke, servers, send } = setup();
        await invoke('onboarding:start');
        const conn = servers[0].connection!;

        const update = { id: 'github-copilot', auth: { status: 'authenticated' } };
        conn.notifications.get('providers/updated')!(update);
        expect(send).toHaveBeenCalledWith('onboarding-providers', update);

        const progress = { taskId: 't1', title: 'Loading models', type: 'start' };
        conn.notifications.get('$/progress')!(progress);
        expect(servers[0].recordInitProgress).toHaveBeenCalledWith(progress);
    });

    it('reports why the server failed', async () => {
        FakeServer.failWith = 'spawn ENOENT';
        const { invoke } = setup();
        expect(await invoke('onboarding:start')).toMatchObject({ status: 'failed', error: 'spawn ENOENT' });
    });

    it('restarts cleanly, ignores the old server, and goes idle when stopped', async () => {
        const { invoke, servers, send } = setup();
        await invoke('onboarding:start');
        await invoke('onboarding:start');
        expect(servers).toHaveLength(2);
        expect(servers[0].stop).toHaveBeenCalled();

        send.mockClear();
        servers[0].connection!.notifications.get('providers/updated')!({ id: 'stale' });
        expect(send).not.toHaveBeenCalled();

        await invoke('onboarding:stop');
        expect(servers[1].stop).toHaveBeenCalled();
        expect(await invoke('onboarding:status')).toMatchObject({ status: 'idle' });
    });

    it('stops the server when the page reloads', async () => {
        const { invoke, servers, mainWindow } = setup();
        await invoke('onboarding:start');
        mainWindow.webContents.emit('did-finish-load');
        await Promise.resolve();
        expect(servers[0].stop).toHaveBeenCalled();
        expect(await invoke('onboarding:status')).toMatchObject({ status: 'idle' });
    });

    it('opens URLs through the external-URL allowlist', async () => {
        const { invoke } = setup();
        await invoke('onboarding:open-url', { url: 'https://github.com/login/device' });
        expect(openUrl).toHaveBeenCalledWith({ url: 'https://github.com/login/device' });
    });

    it('ignores other senders', async () => {
        const { invoke, servers } = setup();
        expect(await invoke('onboarding:start', undefined, 42)).toEqual({ error: { code: 'untrusted', message: 'Rejected' } });
        expect(servers).toHaveLength(0);
    });
});

describe('findGitRepos', () => {
    let home: string;

    beforeEach(() => {
        home = fs.mkdtempSync(path.join(os.tmpdir(), 'eca-home-'));
    });

    afterEach(() => {
        fs.rmSync(home, { recursive: true, force: true });
    });

    /** A git repo at `rel` with these root files, last used at `when`. */
    function repo(rel: string, files: string[], when: Date): string {
        const dir = path.join(home, rel);
        fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
        for (const f of files) fs.writeFileSync(path.join(dir, f), '');
        const index = path.join(dir, '.git', 'index');
        fs.writeFileSync(index, '');
        fs.utimesSync(index, when, when);
        fs.utimesSync(path.join(dir, '.git'), when, when);
        return dir;
    }

    it('lists repositories of the usual code folders, most recently used first', async () => {
        repo('dev/alpha', ['package.json', 'tsconfig.json'], new Date(2024, 0, 1));
        repo('code/beta', ['deps.edn'], new Date(2025, 0, 1));
        repo('dev/team/gamma', [], new Date(2023, 0, 1));
        repo('dev/team/deep/delta', [], new Date(2026, 0, 1)); // too deep
        repo('Music/epsilon', [], new Date(2026, 0, 1)); // not a code folder
        fs.mkdirSync(path.join(home, 'dev', 'scratch', 'notes'), { recursive: true });

        const found = await findGitRepos(home);
        expect(found.map((r) => r.name)).toEqual(['beta', 'alpha', 'gamma']);
        expect(found.map((r) => r.note)).toEqual(['git · Clojure', 'git · TypeScript', 'git']);
        expect(found[0].uri).toBe(pathToFileURL(path.join(home, 'code', 'beta')).href);

        expect((await findGitRepos(home, 2)).map((r) => r.name)).toEqual(['beta', 'alpha']);
    });

    it('returns nothing when there is no code folder', async () => {
        expect(await findGitRepos(home)).toEqual([]);
    });

    it('leaves ~/Documents alone on macOS (it would trigger a privacy prompt)', async () => {
        repo('Documents/GitHub/zeta', [], new Date(2025, 0, 1));
        expect((await findGitRepos(home, 5, 300, 1500, 'linux')).map((r) => r.name)).toEqual(['zeta']);
        expect(await findGitRepos(home, 5, 300, 1500, 'darwin')).toEqual([]);
        expect(codeDirsFor('darwin').some((d) => d.startsWith('Documents'))).toBe(false);
    });

    it('gives up at its deadline with what it found', async () => {
        repo('dev/alpha', [], new Date(2024, 0, 1));
        expect(await findGitRepos(home, 5, 300, -1)).toEqual([]);
    });
});
