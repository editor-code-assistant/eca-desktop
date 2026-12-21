import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { Readable } from 'stream';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

// ── Mocks ──
//
// Mock `os` so we can vary platform/arch per test without touching the
// real host. Spread the real module so things like homedir() still work
// (constants.ts and fs helpers rely on them).
const osMock = vi.hoisted(() => ({
    platform: vi.fn(() => 'linux' as NodeJS.Platform),
    arch: vi.fn(() => 'x64' as string),
}));
vi.mock('os', async (importOriginal) => {
    const actual = await importOriginal<typeof import('os')>();
    return {
        ...actual,
        platform: (...args: unknown[]) => osMock.platform(...(args as [])),
        arch: (...args: unknown[]) => osMock.arch(...(args as [])),
        default: { ...actual, platform: () => osMock.platform(), arch: () => osMock.arch() },
    };
});

// Mock `fs` with passthrough renameSync / linkSync that individual tests
// can override (vi.spyOn can't patch the non-configurable ESM namespace).
type RenameSyncFn = (oldPath: fs.PathLike, newPath: fs.PathLike) => void;
const fsMock = vi.hoisted(() => ({
    renameSync: undefined as RenameSyncFn | undefined,
    linkSync: undefined as RenameSyncFn | undefined,
}));
vi.mock('fs', async (importOriginal) => {
    const actual = await importOriginal<typeof fs>();
    const renameSync: RenameSyncFn = (oldPath, newPath) =>
        (fsMock.renameSync ?? actual.renameSync)(oldPath, newPath);
    const linkSync: RenameSyncFn = (existingPath, newPath) =>
        (fsMock.linkSync ?? actual.linkSync)(existingPath, newPath);
    return {
        ...actual,
        renameSync,
        linkSync,
        default: { ...actual, renameSync, linkSync },
    };
});

// Mock `child_process` so killServerProcess tests can observe taskkill
// spawns, and the pruning tests can fake the `ps` process listing.
// start()/stop() lifecycle tests are skipped (see EOF notes), so nothing
// else in this file spawns.
type ExecFileCb = (err: Error | null, stdout: string, stderr: string) => void;
const spawnMock = vi.hoisted(() => vi.fn());
const execFileMock = vi.hoisted(() => vi.fn());
vi.mock('child_process', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    const spawn = (...args: unknown[]) => spawnMock(...args);
    const execFile = (...args: unknown[]) => execFileMock(...args);
    return { ...actual, spawn, execFile, default: { ...actual, spawn, execFile } };
});

// Mock extract-zip: the download tests "extract" a fake binary.
const extractZipMock = vi.hoisted(() => vi.fn());
vi.mock('extract-zip', () => ({
    default: (zip: string, opts: { dir: string }) => extractZipMock(zip, opts),
}));

// Mock follow-redirects. Each test configures the next https.get call
// via the mockHttpsGet.mockImplementationOnce shim below.
const mockHttpsGet = vi.hoisted(() => vi.fn());
vi.mock('follow-redirects', () => ({
    https: {
        get: (
            url: string,
            opts: unknown,
            cb?: (res: unknown) => void,
        ) => mockHttpsGet(url, opts, cb),
    },
}));

// Mock electron for any transitive imports.
vi.mock('electron', () => ({
    BrowserWindow: vi.fn(),
    app: { getPath: () => '/tmp' },
}));

import { EcaServer, EcaServerStatus, buildInitializeParams, killServerProcess } from '../server';
import { HTTP_MAX_RETRIES } from '../constants';
import type { ChildProcess } from 'child_process';

// ── Helpers ──

interface HttpsResponseOpts {
    statusCode?: number;
    body?: string | object;
    requestError?: Error;
}

// Shared mock implementation factory used by both the one-shot and the
// persistent configure helpers.
function makeHttpsImpl(opts: HttpsResponseOpts) {
    const { statusCode = 200, body = '', requestError } = opts;
    return (
        _url: string,
        options: unknown,
        callback?: (res: unknown) => void,
    ): EventEmitter => {
        // follow-redirects supports both (url, cb) and (url, opts, cb)
        const cb = typeof options === 'function'
            ? (options as (res: unknown) => void)
            : callback!;
        const req = new EventEmitter() as EventEmitter & {
            on: EventEmitter['on'];
        };
        process.nextTick(() => {
            if (requestError) {
                req.emit('error', requestError);
                return;
            }
            const res = new EventEmitter() as EventEmitter & {
                statusCode?: number;
                resume: () => void;
            };
            res.statusCode = statusCode;
            res.resume = (): void => { /* noop */ };
            cb(res);
            // Error path: don't emit data/end.
            if (statusCode >= 200 && statusCode < 300) {
                const text = typeof body === 'string' ? body : JSON.stringify(body);
                res.emit('data', text);
                res.emit('end');
            }
        });
        return req;
    };
}

function configureHttpsOnce(opts: HttpsResponseOpts = {}): void {
    mockHttpsGet.mockImplementationOnce(makeHttpsImpl(opts));
}

// Persistent counterpart for tests that need every call to behave the
// same way (e.g. retry-exhaustion paths where the call is repeated
// HTTP_MAX_RETRIES + 1 times with the same outcome).
function configureHttpsAlways(opts: HttpsResponseOpts = {}): void {
    mockHttpsGet.mockImplementation(makeHttpsImpl(opts));
}

// Helper for tests that exercise the retry loop: prevents the unhandled-
// rejection lint while draining fake timers between attempts.
async function awaitWithFakeTimers<T>(promise: Promise<T>): Promise<T> {
    // Attach a no-op catch BEFORE we yield to the timer driver so a
    // rejection during runAllTimersAsync doesn't surface as unhandled.
    promise.catch(() => undefined);
    await vi.runAllTimersAsync();
    return promise;
}

// ── Tests ──

describe('EcaServer', () => {
    beforeEach(() => {
        mockHttpsGet.mockReset();
        osMock.platform.mockReturnValue('linux');
        osMock.arch.mockReturnValue('x64');
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    describe('initial state', () => {
        it('starts in the Stopped status', () => {
            const s = new EcaServer();
            expect(s.status).toBe(EcaServerStatus.Stopped);
            expect(s.connection).toBeNull();
        });
    });

    describe('startup progress', () => {
        // The status is driven by start(), which needs a spawned process;
        // set it directly to exercise the progress reporting.
        const setStatus = (s: EcaServer, status: EcaServerStatus): void => {
            Object.assign(s, { _status: status });
        };

        it('reports nothing while stopped or running', () => {
            const s = new EcaServer();
            expect(s.getStartupProgress()).toBeNull();
            setStatus(s, EcaServerStatus.Running);
            expect(s.getStartupProgress()).toBeNull();
        });

        it('reports an indeterminate step while starting', () => {
            const s = new EcaServer();
            setStatus(s, EcaServerStatus.Starting);
            expect(s.getStartupProgress()).toEqual({ label: 'Starting ECA server', n: 0, total: 0, phase: 'spawn' });
        });

        it('reports the download stage with bytes while the managed binary downloads', () => {
            const s = new EcaServer();
            setStatus(s, EcaServerStatus.Starting);
            Object.assign(s, {
                _phase: 'Downloading ECA server 1.2.3',
                _phaseKind: 'download',
                _download: { received: 512, total: 2048 },
            });
            expect(s.getStartupProgress()).toEqual({
                label: 'Downloading ECA server 1.2.3',
                n: 0,
                total: 0,
                phase: 'download',
                download: { received: 512, total: 2048 },
            });
        });

        it('counts init tasks and names the one in progress while initializing', () => {
            const s = new EcaServer();
            const onProgress = vi.fn();
            s.onProgress = onProgress;
            setStatus(s, EcaServerStatus.Initializing);

            s.recordInitProgress({ taskId: 't1', title: 'Loading models', type: 'start' });
            s.recordInitProgress({ taskId: 't2', title: 'Starting MCP servers', type: 'start' });
            s.recordInitProgress({ taskId: 't1', title: 'Loading models', type: 'finish' });

            expect(s.getStartupProgress()).toEqual({ label: 'Starting MCP servers', n: 2, total: 2, phase: 'init' });
            expect(onProgress).toHaveBeenCalledTimes(3);
        });

        it('starts without a last error or server version', () => {
            const s = new EcaServer();
            expect(s.lastError).toBeNull();
            expect(s.serverVersion).toBeNull();
            expect(() => s.resetRestartAttempts()).not.toThrow();
        });
    });

    describe('getArtifactName', () => {
        const cases: Array<[NodeJS.Platform, string, string]> = [
            ['darwin', 'x64', 'eca-native-macos-amd64.zip'],
            ['darwin', 'arm64', 'eca-native-macos-aarch64.zip'],
            ['linux', 'x64', 'eca-native-static-linux-amd64.zip'],
            ['linux', 'arm64', 'eca-native-linux-aarch64.zip'],
            ['win32', 'x64', 'eca-native-windows-amd64.zip'],
        ];

        for (const [platform, arch, expected] of cases) {
            it(`returns ${expected} for ${platform}-${arch}`, () => {
                osMock.platform.mockReturnValue(platform);
                osMock.arch.mockReturnValue(arch);
                const s = new EcaServer();
                expect(s.getArtifactName()).toBe(expected);
            });
        }

        it('throws on unsupported platform', () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            osMock.platform.mockReturnValue('freebsd' as any);
            osMock.arch.mockReturnValue('x64');
            const s = new EcaServer();
            expect(() => s.getArtifactName()).toThrow(/Unsupported platform/);
        });

        it('throws on unsupported architecture', () => {
            osMock.platform.mockReturnValue('linux');
            osMock.arch.mockReturnValue('mips');
            const s = new EcaServer();
            expect(() => s.getArtifactName()).toThrow(/Unsupported architecture/);
        });

        it('throws on win32-arm64 (not published)', () => {
            osMock.platform.mockReturnValue('win32');
            osMock.arch.mockReturnValue('arm64');
            const s = new EcaServer();
            expect(() => s.getArtifactName()).toThrow(/Unsupported architecture/);
        });
    });

    describe('getLatestVersion', () => {
        it('returns tag_name of the first release', async () => {
            configureHttpsOnce({
                body: [
                    { tag_name: '0.6.0', assets: [] },
                    { tag_name: '0.5.5' },
                ],
            });
            const s = new EcaServer();
            await expect(s.getLatestVersion()).resolves.toBe('0.6.0');
        });

        it('throws when the API returns an empty array', async () => {
            configureHttpsOnce({ body: [] });
            const s = new EcaServer();
            await expect(s.getLatestVersion()).rejects.toThrow(/No ECA server releases/);
        });

        it('throws when the API returns a non-array', async () => {
            configureHttpsOnce({ body: { message: 'rate limited' } });
            const s = new EcaServer();
            await expect(s.getLatestVersion()).rejects.toThrow(/No ECA server releases/);
        });

        it('throws when the first entry is not a GitHub release shape', async () => {
            configureHttpsOnce({ body: [{ foo: 'bar' }] });
            const s = new EcaServer();
            await expect(s.getLatestVersion()).rejects.toThrow(/No ECA server releases/);
        });

        it('rejects on HTTP error status after exhausting retries', async () => {
            vi.useFakeTimers();
            configureHttpsAlways({ statusCode: 403, body: 'rate limited' });
            const s = new EcaServer();
            const promise = s.getLatestVersion();
            await expect(awaitWithFakeTimers(promise)).rejects.toThrow(/HTTP 403/);
            // 1 initial attempt + HTTP_MAX_RETRIES retries.
            expect(mockHttpsGet).toHaveBeenCalledTimes(HTTP_MAX_RETRIES + 1);
        });

        it('rejects on request error after exhausting retries', async () => {
            vi.useFakeTimers();
            configureHttpsAlways({ requestError: new Error('ECONNRESET') });
            const s = new EcaServer();
            const promise = s.getLatestVersion();
            await expect(awaitWithFakeTimers(promise)).rejects.toThrow(/ECONNRESET/);
            expect(mockHttpsGet).toHaveBeenCalledTimes(HTTP_MAX_RETRIES + 1);
        });

        it('retries on transient failure and eventually succeeds', async () => {
            vi.useFakeTimers();
            // First two attempts fail, third succeeds.
            configureHttpsOnce({ requestError: new Error('ECONNRESET') });
            configureHttpsOnce({ statusCode: 503, body: 'service unavailable' });
            configureHttpsOnce({ body: [{ tag_name: 'v0.6.0' }] });
            const s = new EcaServer();
            const promise = s.getLatestVersion();
            await vi.runAllTimersAsync();
            await expect(promise).resolves.toBe('v0.6.0');
            expect(mockHttpsGet).toHaveBeenCalledTimes(3);
        });
    });

    describe('getLatestVersionSafe', () => {
        it('returns empty string after exhausting retries and logs the reason', async () => {
            vi.useFakeTimers();
            configureHttpsAlways({ statusCode: 500, body: '' });
            const s = new EcaServer();
            const logs: string[] = [];
            s.onLog = (msg): void => { logs.push(msg); };
            const promise = s.getLatestVersionSafe();
            await expect(awaitWithFakeTimers(promise)).resolves.toBe('');
            expect(logs.some((m) => /Could not fetch/i.test(m))).toBe(true);
            expect(mockHttpsGet).toHaveBeenCalledTimes(HTTP_MAX_RETRIES + 1);
        });

        it('returns tag_name on success', async () => {
            configureHttpsOnce({ body: [{ tag_name: 'v1.2.3' }] });
            const s = new EcaServer();
            await expect(s.getLatestVersionSafe()).resolves.toBe('v1.2.3');
        });
    });

    describe('getExpectedChecksum', () => {
        const artifact = 'eca-native-static-linux-amd64.zip';
        const hex64 = 'cafebabe'.repeat(8); // 64 hex chars

        // The per-artifact `<artifact>.sha256` fetch now precedes the
        // sha256sums.txt fallback. A successful-but-garbage response is
        // the cheapest way to reach the fallback in tests without
        // driving the 404 retry loop's backoff timers.
        const artifactShaMiss = (): void => {
            configureHttpsOnce({ body: 'not a checksum' });
        };

        it('returns the digest from the per-artifact .sha256 asset', async () => {
            configureHttpsOnce({ body: `${hex64.toUpperCase()}\n` });
            const s = new EcaServer();
            await expect(s.getExpectedChecksum('v0.6.0', artifact))
                .resolves.toBe(hex64);
        });

        it('tolerates `hex  filename` format in the per-artifact asset', async () => {
            configureHttpsOnce({ body: `${hex64}  ${artifact}\n` });
            const s = new EcaServer();
            await expect(s.getExpectedChecksum('v0.6.0', artifact))
                .resolves.toBe(hex64);
        });

        it('falls back to sha256sums.txt when the artifact asset is missing', async () => {
            vi.useFakeTimers();
            // The .sha256 fetch 404s through its whole retry budget first.
            for (let i = 0; i < HTTP_MAX_RETRIES + 1; i++) {
                configureHttpsOnce({ statusCode: 404 });
            }
            configureHttpsOnce({ body: `abc123  ${artifact}\n` });
            const s = new EcaServer();
            const promise = s.getExpectedChecksum('v0.6.0', artifact);
            await expect(awaitWithFakeTimers(promise)).resolves.toBe('abc123');
        });

        it('parses `hex  filename` lines and returns the lowercased hex', async () => {
            artifactShaMiss();
            configureHttpsOnce({
                body: [
                    'deadbeef  eca-native-macos-amd64.zip',
                    `CAFEBABE  ${artifact}`,
                    'f00df00d  eca-native-windows-amd64.zip',
                ].join('\n'),
            });
            const s = new EcaServer();
            await expect(s.getExpectedChecksum('v0.6.0', artifact))
                .resolves.toBe('cafebabe');
        });

        it('ignores # comments and blank lines', async () => {
            artifactShaMiss();
            configureHttpsOnce({
                body: [
                    '# ECA checksums',
                    '',
                    '   ',
                    `abc123  ${artifact}`,
                ].join('\n'),
            });
            const s = new EcaServer();
            await expect(s.getExpectedChecksum('v0.6.0', artifact))
                .resolves.toBe('abc123');
        });

        it('tolerates GNU `*filename` binary-mode marker', async () => {
            artifactShaMiss();
            configureHttpsOnce({
                body: `abc  *${artifact}\n`,
            });
            const s = new EcaServer();
            await expect(s.getExpectedChecksum('v0.6.0', artifact))
                .resolves.toBe('abc');
        });

        it('returns null when the artifact is not listed', async () => {
            artifactShaMiss();
            configureHttpsOnce({
                body: 'deadbeef  some-other-file.zip\n',
            });
            const s = new EcaServer();
            await expect(s.getExpectedChecksum('v0.6.0', artifact)).resolves.toBeNull();
        });

        it('returns null after exhausting retries when no checksum asset exists', async () => {
            vi.useFakeTimers();
            configureHttpsAlways({ statusCode: 404 });
            const s = new EcaServer();
            const logs: string[] = [];
            s.onLog = (msg): void => { logs.push(msg); };
            const promise = s.getExpectedChecksum('v0.6.0', artifact);
            await expect(awaitWithFakeTimers(promise)).resolves.toBeNull();
            expect(logs.some((m) => /No sha256sums\.txt/i.test(m))).toBe(true);
            // Both the per-artifact and the aggregate fetch honour the
            // retry budget before giving up.
            expect(mockHttpsGet).toHaveBeenCalledTimes(2 * (HTTP_MAX_RETRIES + 1));
        });

        it('retries the artifact checksum fetch on transient failure and succeeds', async () => {
            vi.useFakeTimers();
            // First attempt blips, second returns the digest.
            configureHttpsOnce({ requestError: new Error('ETIMEDOUT') });
            configureHttpsOnce({ body: `${hex64}\n` });
            const s = new EcaServer();
            const promise = s.getExpectedChecksum('v0.6.0', artifact);
            await vi.runAllTimersAsync();
            await expect(promise).resolves.toBe(hex64);
            expect(mockHttpsGet).toHaveBeenCalledTimes(2);
        });

        it('skips malformed lines (single-token)', async () => {
            artifactShaMiss();
            configureHttpsOnce({
                body: [
                    'orphan-token',
                    `abc123  ${artifact}`,
                ].join('\n'),
            });
            const s = new EcaServer();
            await expect(s.getExpectedChecksum('v0.6.0', artifact))
                .resolves.toBe('abc123');
        });
    });

    describe('versioned managed binaries', () => {
        let dataDir: string;
        let prevDataDir: string | undefined;
        let logs: string[];

        beforeEach(() => {
            prevDataDir = process.env.ECA_DESKTOP_DATA_DIR;
            dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eca-data-'));
            process.env.ECA_DESKTOP_DATA_DIR = dataDir;
            logs = [];
            execFileMock.mockReset();
            extractZipMock.mockReset();
            setProcessList([]);
        });

        afterEach(() => {
            fsMock.renameSync = undefined;
            fsMock.linkSync = undefined;
            if (prevDataDir === undefined) delete process.env.ECA_DESKTOP_DATA_DIR;
            else process.env.ECA_DESKTOP_DATA_DIR = prevDataDir;
            fs.rmSync(dataDir, { recursive: true, force: true });
        });

        /** What the mocked `ps -A -ww -o args=` prints. */
        function setProcessList(commands: string[]): void {
            execFileMock.mockImplementation((_file: string, _args: string[], _opts: unknown, cb: ExecFileCb) => {
                cb(null, commands.map((c) => `${c}\n`).join(''), '');
            });
        }

        function newServer(): EcaServer {
            const s = new EcaServer();
            s.onLog = (msg): void => { logs.push(msg); };
            return s;
        }

        const versionDir = (v: string): string => path.join(dataDir, 'versions', v);
        const versionBinary = (v: string): string => path.join(versionDir(v), 'eca');
        const legacyBinary = (): string => path.join(dataDir, 'eca');

        function install(v: string, content = v): void {
            fs.mkdirSync(versionDir(v), { recursive: true });
            fs.writeFileSync(versionBinary(v), content);
        }

        function setCurrent(v: string): void {
            fs.writeFileSync(path.join(dataDir, 'eca-version'), v);
        }

        /** Let background pruning (fire-and-forget) settle. */
        async function flush(): Promise<void> {
            for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
        }

        describe('installVersionBinary', () => {
            let staged: string;

            beforeEach(() => {
                staged = path.join(dataDir, '.eca-download-test', 'eca');
                fs.mkdirSync(path.dirname(staged), { recursive: true });
                fs.writeFileSync(staged, 'new');
            });

            it('installs into the version directory', () => {
                const s = newServer();
                const target = s.getVersionBinaryPath('1.2.3');
                expect(target).toBe(versionBinary('1.2.3'));
                expect(s.installVersionBinary(staged, target)).toBe(true);
                expect(fs.readFileSync(target, 'utf8')).toBe('new');
            });

            it('keeps an existing version binary instead of overwriting it', () => {
                install('1.2.3', 'old');
                const s = newServer();
                expect(s.installVersionBinary(staged, versionBinary('1.2.3'))).toBe(false);
                expect(fs.readFileSync(versionBinary('1.2.3'), 'utf8')).toBe('old');
            });

            it('falls back to a rename where hard links are unsupported', () => {
                fsMock.linkSync = () => {
                    throw Object.assign(new Error('EPERM: no links'), { code: 'EPERM' });
                };
                const s = newServer();
                expect(s.installVersionBinary(staged, versionBinary('1.2.3'))).toBe(true);
                expect(fs.readFileSync(versionBinary('1.2.3'), 'utf8')).toBe('new');
                expect(fs.existsSync(staged)).toBe(false);
            });

            it('never renames over an existing binary in the fallback', () => {
                install('1.2.3', 'old');
                const rename = vi.fn();
                fsMock.renameSync = rename;
                fsMock.linkSync = () => {
                    throw Object.assign(new Error('EPERM: no links'), { code: 'EPERM' });
                };
                expect(newServer().installVersionBinary(staged, versionBinary('1.2.3'))).toBe(false);
                expect(rename).not.toHaveBeenCalled();
                expect(fs.readFileSync(versionBinary('1.2.3'), 'utf8')).toBe('old');
            });

            it('rethrows unexpected link errors', () => {
                fsMock.linkSync = () => {
                    throw Object.assign(new Error('EIO: disk'), { code: 'EIO' });
                };
                expect(() => newServer().installVersionBinary(staged, versionBinary('1.2.3')))
                    .toThrow(/EIO/);
            });

            it('refuses version names that are not plain directory names', () => {
                const s = newServer();
                expect(() => s.getVersionBinaryPath('../x')).toThrow(/unexpected/);
                expect(() => s.getVersionBinaryPath('..')).toThrow(/unexpected/);
            });
        });

        describe('downloadServer', () => {
            beforeEach(() => {
                // The binary download: a body stream like follow-redirects'.
                mockHttpsGet.mockImplementation((_url: string, _opts: unknown, cb: (res: unknown) => void) => {
                    const req = new EventEmitter();
                    process.nextTick(() => {
                        const res = Object.assign(Readable.from([Buffer.from('zip')]), {
                            statusCode: 200,
                            headers: { 'content-length': '3' },
                        });
                        cb(res);
                    });
                    return req;
                });
                extractZipMock.mockImplementation(async (_zip: string, opts: { dir: string }) => {
                    fs.writeFileSync(path.join(opts.dir, 'eca'), 'downloaded');
                });
            });

            it('installs the version in its own directory and points the marker at it', async () => {
                install('1.0.0', 'old');
                setCurrent('1.0.0');
                // Another session still runs it.
                setProcessList([`${versionBinary('1.0.0')} server`]);
                const s = newServer();
                vi.spyOn(s, 'getExpectedChecksum').mockResolvedValue(null);
                await s.downloadServer('1.1.0');
                await flush();
                expect(fs.readFileSync(versionBinary('1.1.0'), 'utf8')).toBe('downloaded');
                expect(s.readVersionFile()).toBe('1.1.0');
                // The previous version is never touched by the install.
                expect(fs.readFileSync(versionBinary('1.0.0'), 'utf8')).toBe('old');
                // No stage dir left behind.
                expect(fs.readdirSync(dataDir).some((e) => e.startsWith('.eca-download-'))).toBe(false);
            });

            it('keeps an installed copy of the version and still writes the marker', async () => {
                install('1.1.0', 'running');
                setCurrent('1.0.0');
                const s = newServer();
                vi.spyOn(s, 'getExpectedChecksum').mockResolvedValue(null);
                await s.downloadServer('1.1.0');
                expect(fs.readFileSync(versionBinary('1.1.0'), 'utf8')).toBe('running');
                expect(s.readVersionFile()).toBe('1.1.0');
                expect(logs.some((m) => /installed already/.test(m))).toBe(true);
            });

            it('prunes unused older versions after installing', async () => {
                install('1.0.0');
                setCurrent('1.0.0');
                const s = newServer();
                vi.spyOn(s, 'getExpectedChecksum').mockResolvedValue(null);
                await s.downloadServer('1.1.0');
                await flush();
                expect(fs.existsSync(versionDir('1.0.0'))).toBe(false);
                expect(fs.existsSync(versionBinary('1.1.0'))).toBe(true);
            });
        });

        describe('ensureServer', () => {
            it('starts the up-to-date version from its directory', async () => {
                install('1.0.0');
                setCurrent('1.0.0');
                const s = newServer();
                vi.spyOn(s, 'getLatestVersionSafe').mockResolvedValue('1.0.0');
                const download = vi.spyOn(s, 'downloadServer');
                await expect(s.ensureServer()).resolves.toBe(versionBinary('1.0.0'));
                expect(download).not.toHaveBeenCalled();
            });

            it('returns the versioned path of a freshly downloaded update', async () => {
                install('1.0.0');
                setCurrent('1.0.0');
                const s = newServer();
                vi.spyOn(s, 'getLatestVersionSafe').mockResolvedValue('1.1.0');
                vi.spyOn(s, 'downloadServer').mockImplementation(async (v) => {
                    install(v);
                    setCurrent(v);
                });
                await expect(s.ensureServer()).resolves.toBe(versionBinary('1.1.0'));
            });

            it('falls back to the installed binary when the update download fails', async () => {
                install('1.0.0');
                setCurrent('1.0.0');
                const s = newServer();
                vi.spyOn(s, 'getLatestVersionSafe').mockResolvedValue('1.1.0');
                vi.spyOn(s, 'downloadServer').mockRejectedValue(new Error('HTTP 404 downloading'));
                await expect(s.ensureServer()).resolves.toBe(versionBinary('1.0.0'));
                expect(logs.some((m) => /Failed to update ECA server to 1\.1\.0 \(HTTP 404/.test(m))).toBe(true);
            });

            it('still fails when the download fails and nothing is installed', async () => {
                const s = newServer();
                vi.spyOn(s, 'getLatestVersionSafe').mockResolvedValue('1.1.0');
                vi.spyOn(s, 'downloadServer').mockRejectedValue(new Error('HTTP 404 downloading'));
                await expect(s.ensureServer()).rejects.toThrow(/HTTP 404/);
            });

            it('keeps using an up-to-date legacy binary without re-downloading it', async () => {
                fs.writeFileSync(legacyBinary(), 'legacy');
                setCurrent('1.0.0');
                const s = newServer();
                vi.spyOn(s, 'getLatestVersionSafe').mockResolvedValue('1.0.0');
                const download = vi.spyOn(s, 'downloadServer');
                await expect(s.ensureServer()).resolves.toBe(legacyBinary());
                expect(download).not.toHaveBeenCalled();
                await flush();
                // No versioned install of the current version: kept.
                expect(fs.existsSync(legacyBinary())).toBe(true);
            });

            it('uses the legacy binary when offline', async () => {
                fs.writeFileSync(legacyBinary(), 'legacy');
                setCurrent('1.0.0');
                const s = newServer();
                vi.spyOn(s, 'getLatestVersionSafe').mockResolvedValue('');
                await expect(s.ensureServer()).resolves.toBe(legacyBinary());
            });
        });

        describe('pruneOldVersions', () => {
            it('deletes unused older versions, keeps in-use, current and newer ones', async () => {
                for (const v of ['0.9.0', '1.0.0', '1.5.0', '2.0.0', '3.0.0']) install(v);
                setCurrent('2.0.0');
                setProcessList([
                    'bash',
                    `${versionBinary('1.0.0')} server`,
                    // Same prefix, another version: doesn't keep 1.5.0.
                    `${versionDir('1.5.0')}.1/eca server`,
                ]);
                await newServer().pruneOldVersions();
                expect(fs.existsSync(versionDir('0.9.0'))).toBe(false);
                expect(fs.existsSync(versionDir('1.0.0'))).toBe(true);
                expect(fs.existsSync(versionDir('1.5.0'))).toBe(false);
                expect(fs.existsSync(versionDir('2.0.0'))).toBe(true);
                expect(fs.existsSync(versionDir('3.0.0'))).toBe(true);
                expect(execFileMock).toHaveBeenCalledWith(
                    'ps', ['-A', '-ww', '-o', 'args='], expect.anything(), expect.any(Function),
                );
            });

            it('keeps everything when the current version binary is missing', async () => {
                install('1.0.0');
                fs.writeFileSync(legacyBinary(), 'legacy');
                setCurrent('2.0.0');
                await newServer().pruneOldVersions();
                expect(fs.existsSync(versionDir('1.0.0'))).toBe(true);
                expect(fs.existsSync(legacyBinary())).toBe(true);
                expect(execFileMock).not.toHaveBeenCalled();
            });

            it('deletes nothing when processes cannot be listed', async () => {
                install('1.0.0');
                install('2.0.0');
                setCurrent('2.0.0');
                execFileMock.mockImplementation((_f: string, _a: string[], _o: unknown, cb: ExecFileCb) => {
                    cb(new Error('spawn ps ENOENT'), '', '');
                });
                await newServer().pruneOldVersions();
                expect(fs.existsSync(versionDir('1.0.0'))).toBe(true);
            });

            it('keeps the legacy binary while a process runs it, deletes it after', async () => {
                fs.writeFileSync(legacyBinary(), 'legacy');
                install('2.0.0');
                setCurrent('2.0.0');
                setProcessList([`flatpak-spawn --host --watch-bus ${legacyBinary()} server`]);
                await newServer().pruneOldVersions();
                expect(fs.existsSync(legacyBinary())).toBe(true);

                setProcessList([`${legacyBinary()}-other server`]);
                await newServer().pruneOldVersions();
                expect(fs.existsSync(legacyBinary())).toBe(false);
                expect(fs.existsSync(versionBinary('2.0.0'))).toBe(true);
            });

            it('removes binaries parked by older Windows installs', async () => {
                fs.writeFileSync(path.join(dataDir, 'eca.old-1700000000000'), 'stale');
                await newServer().pruneOldVersions();
                expect(fs.readdirSync(dataDir).some((e) => e.startsWith('eca.old-'))).toBe(false);
            });

            it('just tries to delete on Windows, without listing processes', async () => {
                osMock.platform.mockReturnValue('win32');
                fs.mkdirSync(versionDir('1.0.0'), { recursive: true });
                fs.writeFileSync(path.join(versionDir('1.0.0'), 'eca.exe'), 'old');
                fs.mkdirSync(versionDir('2.0.0'), { recursive: true });
                fs.writeFileSync(path.join(versionDir('2.0.0'), 'eca.exe'), 'current');
                setCurrent('2.0.0');
                await newServer().pruneOldVersions();
                expect(fs.existsSync(versionDir('1.0.0'))).toBe(false);
                expect(fs.existsSync(versionDir('2.0.0'))).toBe(true);
                expect(execFileMock).not.toHaveBeenCalled();
            });
        });

        describe('invalidateManagedBinary', () => {
            it('drops the marker and the unused broken version', async () => {
                install('1.0.0');
                setCurrent('1.0.0');
                const s = newServer();
                await s.invalidateManagedBinary(versionBinary('1.0.0'));
                expect(s.readVersionFile()).toBe('');
                expect(fs.existsSync(versionDir('1.0.0'))).toBe(false);
            });

            it('keeps a version another process still runs', async () => {
                install('1.0.0');
                setCurrent('1.0.0');
                setProcessList([`${versionBinary('1.0.0')} server`]);
                const s = newServer();
                await s.invalidateManagedBinary(versionBinary('1.0.0'));
                expect(s.readVersionFile()).toBe('');
                expect(fs.existsSync(versionBinary('1.0.0'))).toBe(true);
            });

            it('keeps the legacy binary while in use, deletes it when not', async () => {
                fs.writeFileSync(legacyBinary(), 'legacy');
                setCurrent('1.0.0');
                setProcessList([`${legacyBinary()} server`]);
                const s = newServer();
                await s.invalidateManagedBinary(legacyBinary());
                expect(fs.existsSync(legacyBinary())).toBe(true);

                setProcessList([]);
                await s.invalidateManagedBinary(legacyBinary());
                expect(fs.existsSync(legacyBinary())).toBe(false);
            });
        });
    });

    describe('buildInitializeParams', () => {
        const workspaceFolders = [{ name: 'my-app', uri: 'file:///home/you/my-app' }];

        it('sends the app process ID, which the server watches to exit with the app', () => {
            const params = buildInitializeParams({ workspaceFolders, sendProcessId: true });
            expect(params.processId).toBe(process.pid);
            expect(params.workspaceFolders).toEqual(workspaceFolders);
        });

        it('leaves processId out when sendProcessId is off (sandboxed servers)', () => {
            const params = buildInitializeParams({ workspaceFolders, sendProcessId: false });
            expect(params).not.toHaveProperty('processId');
            expect(params.clientInfo.name).toBe('Desktop');
            expect(params.workspaceFolders).toEqual(workspaceFolders);
        });

        it('passes initializationOptions only when set', () => {
            expect(buildInitializeParams({ workspaceFolders, sendProcessId: true }))
                .not.toHaveProperty('initializationOptions');
            const initializationOptions = { providers: {} };
            expect(buildInitializeParams({ workspaceFolders, sendProcessId: true, initializationOptions }).initializationOptions)
                .toBe(initializationOptions);
        });
    });

    describe('killServerProcess', () => {
        beforeEach(() => {
            spawnMock.mockReset();
        });

        function fakeProc(pid: number | undefined): { proc: ChildProcess; kill: ReturnType<typeof vi.fn> } {
            const kill = vi.fn();
            return { proc: { pid, kill } as unknown as ChildProcess, kill };
        }

        it('sends the signal directly on POSIX', () => {
            const { proc, kill } = fakeProc(42);
            killServerProcess(proc, 'SIGTERM');
            expect(kill).toHaveBeenCalledWith('SIGTERM');
            expect(spawnMock).not.toHaveBeenCalled();
        });

        it('kills the whole tree via taskkill on win32', () => {
            osMock.platform.mockReturnValue('win32');
            spawnMock.mockReturnValue(new EventEmitter());
            const { proc, kill } = fakeProc(42);
            killServerProcess(proc, 'SIGTERM');
            expect(spawnMock).toHaveBeenCalledWith(
                'taskkill',
                ['/pid', '42', '/T', '/F'],
                { stdio: 'ignore', windowsHide: true },
            );
            expect(kill).not.toHaveBeenCalled();
        });

        it('falls back to a direct kill when taskkill cannot start', () => {
            osMock.platform.mockReturnValue('win32');
            const taskkill = new EventEmitter();
            spawnMock.mockReturnValue(taskkill);
            const { proc, kill } = fakeProc(42);
            killServerProcess(proc, 'SIGKILL');
            taskkill.emit('error', new Error('ENOENT'));
            expect(kill).toHaveBeenCalledWith('SIGKILL');
        });

        it('sends the signal directly on win32 when the pid is unavailable', () => {
            osMock.platform.mockReturnValue('win32');
            const { proc, kill } = fakeProc(undefined);
            killServerProcess(proc, 'SIGTERM');
            expect(kill).toHaveBeenCalledWith('SIGTERM');
            expect(spawnMock).not.toHaveBeenCalled();
        });
    });

    // NOTE: `compareVersions` itself is unit-tested in version.test.ts.
    // The warning it drives is only observable via the `initialize`
    // response path in start(), which requires spawning a real
    // child_process + rpc connection to exercise.
    it.skip('compareVersions warns on older server versions (requires spawn mock)', () => {
        // Skipped: would require mocking child_process.spawn + vscode-jsonrpc
        // MessageConnection, which is beyond the scope of this unit test.
    });

    // NOTE: start() / stop() lifecycle and scheduleAutoRestart require
    // mocking child_process.spawn to return a fake ChildProcess and
    // vscode-jsonrpc's createMessageConnection to return a fake
    // MessageConnection. The interaction between the two (listen() +
    // sendRequest Promise.race with SERVER_INIT_TIMEOUT_MS) is
    // non-trivial to reproduce faithfully in isolation without
    // accidentally exercising real I/O. The pure helper methods above
    // already cover the testable surface that doesn't need a live
    // process.
    it.skip('start() times out on initialize and transitions to Failed (requires spawn mock)', () => {});
    it.skip('stop() escalates SIGTERM to SIGKILL after the grace window', () => {});
    it.skip('unexpected close triggers scheduleAutoRestart', () => {});
    it.skip('intentional stop suppresses auto-restart', () => {});
});
