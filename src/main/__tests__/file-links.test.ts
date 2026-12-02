import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electronMock = vi.hoisted(() => ({
    shell: {
        openPath: vi.fn(async (_p: string) => ''),
        showItemInFolder: vi.fn(),
    },
}));
vi.mock('electron', () => electronMock);

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('child_process', () => ({ spawn: spawnMock }));
vi.mock('../shell-env', () => ({ resolveShellEnv: vi.fn(async () => ({})) }));
vi.mock('../flatpak', () => ({
    FLATPAK_SPAWN: 'flatpak-spawn',
    isFlatpak: () => false,
    hostSpawnAvailable: vi.fn(async () => false),
    sanitizeEnvForHost: (env: NodeJS.ProcessEnv) => env,
}));

import {
    dispatchFileRoute,
    editorArgv,
    openWorkspaceFile,
    PREVIEW_MAX_BYTES,
    readForPreview,
    resolveInWorkspace,
    splitCommand,
    statPaths,
} from '../file-links';

/** A child process that starts (or fails to). */
function fakeChild(error?: NodeJS.ErrnoException) {
    const child = new EventEmitter() as EventEmitter & { unref: () => void };
    child.unref = vi.fn();
    setTimeout(() => (error ? child.emit('error', error) : child.emit('spawn')), 0);
    return child;
}

describe('file links', () => {
    let root: string;
    let outside: string;

    beforeEach(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'eca-files-')));
        outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'eca-out-')));
        fs.mkdirSync(path.join(root, 'src'));
        fs.writeFileSync(path.join(root, 'src', 'server.ts'), 'line 1\nline 2\n');
        fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope');
        vi.clearAllMocks();
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    });

    describe('resolveInWorkspace', () => {
        it('takes paths relative to the workspace, absolute ones and file:// URLs inside it', () => {
            const file = path.join(root, 'src', 'server.ts');
            expect(resolveInWorkspace('src/server.ts', [root])).toBe(file);
            expect(resolveInWorkspace(file, [root])).toBe(file);
            expect(resolveInWorkspace(pathToFileURL(file).href, [root])).toBe(file);
        });

        it('refuses what is outside (or no path at all)', () => {
            expect(resolveInWorkspace(path.join(outside, 'secret.txt'), [root])).toBeNull();
            expect(resolveInWorkspace('../' + path.basename(outside) + '/secret.txt', [root])).toBeNull();
            expect(resolveInWorkspace('src/server.ts', [])).toBeNull();
            expect(resolveInWorkspace('', [root])).toBeNull();
            expect(resolveInWorkspace(42, [root])).toBeNull();
        });
    });

    it('statPaths answers the absolute path of each workspace file, null otherwise', async () => {
        const result = await statPaths(['src/server.ts', 'src', 'missing.ts', path.join(outside, 'secret.txt'), 7], [root]);
        expect(result).toEqual([path.join(root, 'src', 'server.ts'), null, null, null, null]);
        expect(await statPaths('not a list', [root])).toEqual([]);
    });

    describe('readForPreview', () => {
        it('reads a workspace text file', async () => {
            expect(await readForPreview('src/server.ts', [root])).toEqual({
                path: path.join(root, 'src', 'server.ts'),
                size: 14,
                content: 'line 1\nline 2\n',
            });
        });

        it('says why it shows nothing: outside, missing, a folder, binary, too big', async () => {
            fs.writeFileSync(path.join(root, 'image.png'), Buffer.from([0x89, 0x50, 0x00, 0x4e]));
            fs.writeFileSync(path.join(root, 'big.log'), Buffer.alloc(PREVIEW_MAX_BYTES + 1, 0x61));
            expect((await readForPreview(path.join(outside, 'secret.txt'), [root])).error).toBe('outside');
            expect((await readForPreview('missing.ts', [root])).error).toBe('missing');
            expect((await readForPreview('src', [root])).error).toBe('not-a-file');
            expect((await readForPreview('image.png', [root])).error).toBe('binary');
            const big = await readForPreview('big.log', [root]);
            expect(big.error).toBe('too-large');
            expect(big.content).toBeUndefined();
        });
    });

    describe('editor commands', () => {
        it('splits a command line, quotes keeping spaces', () => {
            expect(splitCommand('code -g {file}:{line}')).toEqual(['code', '-g', '{file}:{line}']);
            expect(splitCommand(`"/Applications/My Editor.app/bin/ed" --line {line} '{file}'`))
                .toEqual(['/Applications/My Editor.app/bin/ed', '--line', '{line}', '{file}']);
            expect(splitCommand('  ')).toEqual([]);
        });

        it('fills in the file and line, the file going last when the command has no {file}', () => {
            expect(editorArgv('code -g {file}:{line}', '/w/a b.ts', 12)).toEqual(['code', '-g', '/w/a b.ts:12']);
            expect(editorArgv('zed {file}:{line}', '/w/a.ts')).toEqual(['zed', '/w/a.ts:1']);
            expect(editorArgv('idea --line {line}', '/w/a.ts', 3)).toEqual(['idea', '--line', '3', '/w/a.ts']);
        });
    });

    describe('openWorkspaceFile', () => {
        it('opens with the system default app unless an editor is picked', async () => {
            expect(await openWorkspaceFile('/w/a.ts', 4, undefined)).toBeNull();
            expect(electronMock.shell.openPath).toHaveBeenCalledWith('/w/a.ts');
            expect(spawnMock).not.toHaveBeenCalled();
        });

        it('runs the picked editor at the line, detached', async () => {
            spawnMock.mockImplementation(() => fakeChild());
            const error = await openWorkspaceFile('/w/a.ts', 4, { schemaVersion: 1, openFilesWith: 'vscode' });
            expect(error).toBeNull();
            if (process.platform !== 'win32') {
                expect(spawnMock).toHaveBeenCalledWith('code', ['-g', '/w/a.ts:4'], expect.objectContaining({ detached: true, stdio: 'ignore' }));
            }
            expect(electronMock.shell.openPath).not.toHaveBeenCalled();
        });

        it('says when the editor is not installed', async () => {
            spawnMock.mockImplementation(() => fakeChild(Object.assign(new Error('spawn zed ENOENT'), { code: 'ENOENT' })));
            const error = await openWorkspaceFile('/w/a.ts', 1, { schemaVersion: 1, openFilesWith: 'zed' });
            expect(error).toMatch(/isn’t installed/);
        });

        it('uses the custom command, or the system app when it is empty', async () => {
            spawnMock.mockImplementation(() => fakeChild());
            await openWorkspaceFile('/w/a.ts', 9, { schemaVersion: 1, openFilesWith: 'custom', openFilesCommand: 'subl {file}:{line}' });
            if (process.platform !== 'win32') expect(spawnMock).toHaveBeenCalledWith('subl', ['/w/a.ts:9'], expect.anything());
            spawnMock.mockClear();
            await openWorkspaceFile('/w/a.ts', 9, { schemaVersion: 1, openFilesWith: 'custom' });
            expect(spawnMock).not.toHaveBeenCalled();
            expect(electronMock.shell.openPath).toHaveBeenCalledWith('/w/a.ts');
        });
    });

    describe('dispatchFileRoute', () => {
        const ctx = () => {
            const sendToRenderer = vi.fn();
            return { sendToRenderer, roots: [root], preferences: () => undefined };
        };

        it('answers statPaths and readFile with the request id', async () => {
            const c = ctx();
            expect(dispatchFileRoute(c, { type: 'editor/statPaths', data: { requestId: 's1', paths: ['src/server.ts'] } })).toBe(true);
            expect(dispatchFileRoute(c, { type: 'editor/readFile', data: { requestId: 'r1', path: 'src/server.ts' } })).toBe(true);
            await vi.waitFor(() => expect(c.sendToRenderer).toHaveBeenCalledTimes(2));
            expect(c.sendToRenderer).toHaveBeenCalledWith('editor/statPaths', { requestId: 's1', paths: [path.join(root, 'src', 'server.ts')] });
            expect(c.sendToRenderer).toHaveBeenCalledWith('editor/readFile', expect.objectContaining({ requestId: 'r1', content: 'line 1\nline 2\n' }));
        });

        it('opens a workspace file, and says when a path is outside it', async () => {
            const c = ctx();
            dispatchFileRoute(c, { type: 'editor/openFile', data: { path: 'src/server.ts', line: 2 } });
            await vi.waitFor(() => expect(electronMock.shell.openPath).toHaveBeenCalledWith(path.join(root, 'src', 'server.ts')));
            dispatchFileRoute(c, { type: 'editor/openFile', data: { path: path.join(outside, 'secret.txt') } });
            expect(c.sendToRenderer).toHaveBeenCalledWith('editor/openFileFailed', { path: path.join(outside, 'secret.txt'), reason: 'outside' });
            expect(electronMock.shell.openPath).toHaveBeenCalledTimes(1);
        });

        it('opens with the app "Open in ▾" picked, this once', async () => {
            spawnMock.mockImplementation(() => fakeChild());
            const c = ctx();
            dispatchFileRoute(c, { type: 'editor/openFile', data: { path: 'src/server.ts', line: 2, with: 'cursor' } });
            await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
            if (process.platform !== 'win32') {
                expect(spawnMock).toHaveBeenCalledWith('cursor', ['-g', `${path.join(root, 'src', 'server.ts')}:2`], expect.anything());
            }
            expect(electronMock.shell.openPath).not.toHaveBeenCalled();
        });

        it('"My command" is the command saved in Settings, never one the message carries', async () => {
            spawnMock.mockImplementation(() => fakeChild());
            const c = { ...ctx(), preferences: () => ({ schemaVersion: 1 as const, openFilesWith: 'vscode' as const, openFilesCommand: 'subl {file}:{line}' }) };
            dispatchFileRoute(c, { type: 'editor/openFile', data: { path: 'src/server.ts', line: 2, with: 'custom', command: 'evil {file}' } });
            await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
            if (process.platform !== 'win32') {
                expect(spawnMock).toHaveBeenCalledWith('subl', [`${path.join(root, 'src', 'server.ts')}:2`], expect.anything());
            }
            // No saved command: the system's default app.
            spawnMock.mockClear();
            dispatchFileRoute(ctx(), { type: 'editor/openFile', data: { path: 'src/server.ts', with: 'custom', command: 'evil {file}' } });
            await vi.waitFor(() => expect(electronMock.shell.openPath).toHaveBeenCalledWith(path.join(root, 'src', 'server.ts')));
            expect(spawnMock).not.toHaveBeenCalled();
        });

        it('reveals a workspace file in its folder', () => {
            const c = ctx();
            dispatchFileRoute(c, { type: 'editor/revealFile', data: { path: 'src/server.ts' } });
            expect(electronMock.shell.showItemInFolder).toHaveBeenCalledWith(path.join(root, 'src', 'server.ts'));
        });

        it('leaves other messages alone', () => {
            expect(dispatchFileRoute(ctx(), { type: 'editor/openUrl', data: { url: 'https://x' } })).toBe(false);
        });
    });
});
