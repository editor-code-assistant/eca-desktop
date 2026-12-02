import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Mock electron — editor-actions imports `app`, `dialog` and `shell` at the
// top level. Only the image save exercises the dialogs.
const electronMock = vi.hoisted(() => ({
    app: {
        getPath: vi.fn((_name: string) => '/downloads'),
    },
    dialog: {
        showSaveDialog: vi.fn(async (..._args: unknown[]): Promise<{ canceled: boolean; filePath?: string }> => ({ canceled: true })),
        showMessageBox: vi.fn(async (..._args: unknown[]) => ({ response: 0 })),
    },
    shell: {
        openPath: vi.fn(async () => ''),
        openExternal: vi.fn(async () => {}),
    },
}));
vi.mock('electron', () => ({ BrowserWindow: vi.fn(), ...electronMock }));

describe('getGlobalConfigPath', () => {
    const origEnv = { ...process.env };
    const origPlatform = process.platform;

    beforeEach(() => {
        // Reset the env before each test so prior mutations don't leak.
        process.env = { ...origEnv };
        delete process.env.ECA_CONFIG_PATH;
        delete process.env.XDG_CONFIG_HOME;
    });

    afterEach(async () => {
        process.env = { ...origEnv };
        Object.defineProperty(process, 'platform', { value: origPlatform });
        vi.resetModules();
    });

    async function loadConstants() {
        // Fresh require so module-level `process.platform` checks re-run.
        vi.resetModules();
        return await import('../constants');
    }

    it('honors ECA_CONFIG_PATH when set', async () => {
        process.env.ECA_CONFIG_PATH = '/custom/path/config.json';
        const { getGlobalConfigPath } = await loadConstants();
        expect(getGlobalConfigPath()).toBe('/custom/path/config.json');
    });

    it('ignores empty ECA_CONFIG_PATH and falls through', async () => {
        process.env.ECA_CONFIG_PATH = '   ';
        const { getGlobalConfigPath } = await loadConstants();
        // Should not equal the empty override; falls through to other rules.
        expect(getGlobalConfigPath()).not.toBe('   ');
        expect(getGlobalConfigPath().endsWith('config.json')).toBe(true);
    });

    it('uses XDG_CONFIG_HOME when set (and ECA_CONFIG_PATH unset)', async () => {
        process.env.XDG_CONFIG_HOME = '/some/xdg';
        const { getGlobalConfigPath } = await loadConstants();
        expect(getGlobalConfigPath()).toBe(path.join('/some/xdg', 'eca', 'config.json'));
    });

    it('uses ~/.config/eca/config.json on darwin when no env override', async () => {
        Object.defineProperty(process, 'platform', { value: 'darwin' });
        const { getGlobalConfigPath } = await loadConstants();
        expect(getGlobalConfigPath()).toBe(
            path.join(os.homedir(), '.config', 'eca', 'config.json'),
        );
    });

    it('ignores APPDATA on win32 (matches the eca server, which only reads XDG/~/.config)', async () => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        process.env.APPDATA = 'C:\\Users\\Test\\AppData\\Roaming';
        const { getGlobalConfigPath } = await loadConstants();
        expect(getGlobalConfigPath()).toBe(
            path.join(os.homedir(), '.config', 'eca', 'config.json'),
        );
    });

    it('falls back to ~/.config/eca/config.json on linux', async () => {
        Object.defineProperty(process, 'platform', { value: 'linux' });
        const { getGlobalConfigPath } = await loadConstants();
        expect(getGlobalConfigPath()).toBe(
            path.join(os.homedir(), '.config', 'eca', 'config.json'),
        );
    });
});

describe('readGlobalConfig / writeGlobalConfig / openGlobalConfig', () => {
    let tmpDir: string;
    let configPath: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eca-config-test-'));
        configPath = path.join(tmpDir, 'eca', 'config.json');
        process.env.ECA_CONFIG_PATH = configPath;
        vi.resetModules();
    });

    afterEach(() => {
        delete process.env.ECA_CONFIG_PATH;
        try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch { /* ignore */ }
    });

    async function loadActions() {
        return await import('../editor-actions');
    }

    it('readGlobalConfig returns exists:false with empty contents when file missing', async () => {
        const { readGlobalConfig } = await loadActions();
        const result = readGlobalConfig();
        expect(result.exists).toBe(false);
        expect(result.contents).toBe('');
        expect(result.path).toBe(configPath);
    });

    it('readGlobalConfig returns the contents when file exists', async () => {
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        fs.writeFileSync(configPath, '{"theme":"dark"}\n', 'utf-8');
        const { readGlobalConfig } = await loadActions();
        const result = readGlobalConfig();
        expect(result.exists).toBe(true);
        expect(result.contents).toBe('{"theme":"dark"}\n');
        expect(result.path).toBe(configPath);
    });

    it('writeGlobalConfig rejects invalid JSONC and leaves disk untouched', async () => {
        const { writeGlobalConfig } = await loadActions();
        // A dangling `{` with no closing brace is an unambiguous structural
        // error under JSONC as well.
        const result = writeGlobalConfig({ contents: '{ "broken": ' });
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/Invalid JSONC/);
        expect(fs.existsSync(configPath)).toBe(false);
    });

    it('writeGlobalConfig accepts // and /* */ comments (JSONC)', async () => {
        const { writeGlobalConfig } = await loadActions();
        const contents = [
            '// top-level comment',
            '{',
            '  /* multi-line',
            '     block comment */',
            '  "theme": "dark", // trailing comment',
            '  "models": []',
            '}',
            '',
        ].join('\n');
        const result = writeGlobalConfig({ contents });
        expect(result.ok).toBe(true);
        expect(fs.readFileSync(configPath, 'utf-8')).toBe(contents);
    });

    it('writeGlobalConfig accepts trailing commas (JSONC)', async () => {
        const { writeGlobalConfig } = await loadActions();
        const contents = '{\n  "models": [\n    "a",\n    "b",\n  ],\n}\n';
        const result = writeGlobalConfig({ contents });
        expect(result.ok).toBe(true);
        expect(fs.readFileSync(configPath, 'utf-8')).toBe(contents);
    });

    it('writeGlobalConfig still rejects clearly malformed input', async () => {
        const { writeGlobalConfig } = await loadActions();
        const result = writeGlobalConfig({ contents: 'not json at all {' });
        expect(result.ok).toBe(false);
        expect(fs.existsSync(configPath)).toBe(false);
    });

    it('writeGlobalConfig persists valid JSON and creates parent dirs', async () => {
        const { writeGlobalConfig } = await loadActions();
        const contents = '{\n  "models": [],\n  "mcp": {}\n}\n';
        const result = writeGlobalConfig({ contents });
        expect(result.ok).toBe(true);
        expect(result.path).toBe(configPath);
        expect(fs.readFileSync(configPath, 'utf-8')).toBe(contents);
    });

    it('writeGlobalConfig overwrites an existing file', async () => {
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        fs.writeFileSync(configPath, '{"old":true}', 'utf-8');
        const { writeGlobalConfig } = await loadActions();
        const result = writeGlobalConfig({ contents: '{"old":false}' });
        expect(result.ok).toBe(true);
        expect(fs.readFileSync(configPath, 'utf-8')).toBe('{"old":false}');
    });

    it('writeGlobalConfig does not leave stale temp files in the config dir', async () => {
        const { writeGlobalConfig } = await loadActions();
        writeGlobalConfig({ contents: '{}' });
        const parent = path.dirname(configPath);
        const leftovers = fs
            .readdirSync(parent)
            .filter((name) => name.startsWith('config.json.tmp-'));
        expect(leftovers).toEqual([]);
    });

    it('openGlobalConfig seeds the file with {} when missing', async () => {
        const { openGlobalConfig } = await loadActions();
        openGlobalConfig();
        // Seeded synchronously before shell.openPath is invoked.
        expect(fs.existsSync(configPath)).toBe(true);
        expect(fs.readFileSync(configPath, 'utf-8').trim()).toBe('{}');
    });

    it('openGlobalConfig does not overwrite an existing file', async () => {
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        fs.writeFileSync(configPath, '{"keepme":1}', 'utf-8');
        const { openGlobalConfig } = await loadActions();
        openGlobalConfig();
        expect(fs.readFileSync(configPath, 'utf-8')).toBe('{"keepme":1}');
    });
});

describe('saveImage', () => {
    // A PNG signature and a few bytes: what matters is they come back as is.
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x10]);
    const base64 = bytes.toString('base64');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win = { id: 'main-window' } as any;
    const { showSaveDialog, showMessageBox } = electronMock.dialog;
    let tmpDir: string;
    let downloads: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eca-image-test-'));
        downloads = path.join(tmpDir, 'Downloads');
        fs.mkdirSync(downloads);
        electronMock.app.getPath.mockReturnValue(downloads);
        showSaveDialog.mockReset();
        showMessageBox.mockClear();
        // Fresh module: no image saved yet in this "run".
        vi.resetModules();
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    async function loadActions() {
        return await import('../editor-actions');
    }

    function pick(filePath: string) {
        showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath });
    }

    it('writes the image bytes where the user picked, suggesting its name in Downloads', async () => {
        const target = path.join(tmpDir, 'shot.png');
        pick(target);
        const { saveImage } = await loadActions();

        await saveImage(win, { base64, mediaType: 'image/png', defaultName: 'eca-image-20250101-120000.png' });

        expect(showSaveDialog).toHaveBeenCalledWith(win, {
            title: 'Save Image',
            defaultPath: path.join(downloads, 'eca-image-20250101-120000.png'),
            filters: [
                { name: 'PNG image', extensions: ['png'] },
                { name: 'All Files', extensions: ['*'] },
            ],
        });
        expect(fs.readFileSync(target)).toEqual(bytes);
    });

    it('starts the next save where the last image was saved', async () => {
        const folder = path.join(tmpDir, 'assets');
        fs.mkdirSync(folder);
        pick(path.join(folder, 'one.png'));
        const { saveImage } = await loadActions();
        await saveImage(win, { base64, mediaType: 'image/png', defaultName: 'one.png' });

        showSaveDialog.mockResolvedValueOnce({ canceled: true });
        await saveImage(win, { base64, mediaType: 'image/jpeg', defaultName: 'two.jpg' });

        const [, options] = showSaveDialog.mock.calls[1] as [unknown, { defaultPath: string }];
        expect(options.defaultPath).toBe(path.join(folder, 'two.jpg'));
    });

    it('writes nothing when the dialog is cancelled', async () => {
        showSaveDialog.mockResolvedValueOnce({ canceled: true });
        const { saveImage } = await loadActions();

        await saveImage(win, { base64, mediaType: 'image/png', defaultName: 'eca-image.png' });

        expect(fs.readdirSync(downloads)).toEqual([]);
        expect(showMessageBox).not.toHaveBeenCalled();
    });

    it('suggests a plain file name, never a path', async () => {
        showSaveDialog.mockResolvedValue({ canceled: true });
        const { saveImage } = await loadActions();

        await saveImage(win, { base64, mediaType: 'image/png', defaultName: '../../etc/passwd' });
        await saveImage(win, { base64, mediaType: 'image/png', defaultName: '..\\..\\evil shot?.png' });
        await saveImage(win, { base64, mediaType: 'image/gif', defaultName: '..' });

        const suggested = showSaveDialog.mock.calls.map((call) => (call[1] as { defaultPath: string }).defaultPath);
        expect(suggested).toEqual([
            path.join(downloads, 'passwd'),
            path.join(downloads, 'evil_shot_.png'),
            path.join(downloads, 'eca-image.gif'),
        ]);
    });

    it('refuses what is not an image, without asking', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { saveImage } = await loadActions();

        await saveImage(win, { base64, mediaType: 'text/html', defaultName: 'page.html' });
        await saveImage(win, { base64: '', mediaType: 'image/png', defaultName: 'empty.png' });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await saveImage(win, { base64: 42 as any, mediaType: 'image/png' });

        expect(showSaveDialog).not.toHaveBeenCalled();
        warn.mockRestore();
    });

    it('tells the user when the file can\'t be written', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        pick(path.join(tmpDir, 'missing-folder', 'shot.png'));
        const { saveImage } = await loadActions();

        await saveImage(win, { base64, mediaType: 'image/png', defaultName: 'shot.png' });

        expect(showMessageBox).toHaveBeenCalledWith(win, expect.objectContaining({
            type: 'error',
            message: 'Couldn\'t save the image',
        }));
        error.mockRestore();
    });
});

describe('saveClipboardImage', () => {
    afterEach(() => {
        vi.resetModules();
    });

    it('saves a pasted image to a temp file and answers with its path', async () => {
        const { saveClipboardImage } = await import('../editor-actions');
        const result = saveClipboardImage({ base64Data: Buffer.from('png bytes').toString('base64'), mimeType: 'image/png', requestId: 'r1' });
        expect(result.requestId).toBe('r1');
        expect(result.error).toBeUndefined();
        expect(fs.readFileSync(result.path!, 'utf8')).toBe('png bytes');
        fs.rmSync(result.path!, { force: true });
    });

    it('answers why when an image is too big, without writing it', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { saveClipboardImage, MAX_CLIPBOARD_IMAGE_BYTES } = await import('../editor-actions');
        const big = 'A'.repeat(Math.ceil((MAX_CLIPBOARD_IMAGE_BYTES + 1024) / 3) * 4);
        const result = saveClipboardImage({ base64Data: big, mimeType: 'image/png', requestId: 'r2' });
        expect(result).toEqual({ requestId: 'r2', error: 'too-large', size: expect.any(Number), max: MAX_CLIPBOARD_IMAGE_BYTES });
        expect(result.size).toBeGreaterThan(MAX_CLIPBOARD_IMAGE_BYTES);
        expect(result.path).toBeUndefined();
        warn.mockRestore();
    });
});
