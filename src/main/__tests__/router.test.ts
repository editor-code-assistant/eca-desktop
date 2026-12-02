import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as path from 'path';
import { pathToFileURL } from 'url';
import type { IpcMessage } from '../protocol';

// ── Mocks ──
//
// `vi.mock` is hoisted to the top of the file, so any factory-closed-over
// identifier must be declared via `vi.hoisted` to also be available at
// hoist time. Using a regular `const` would crash with a TDZ error.

const editorActionsMock = vi.hoisted(() => ({
    openUrl: vi.fn(),
    saveFile: vi.fn(async () => {}),
    saveClipboardImage: vi.fn(() => null),
    saveImage: vi.fn(async () => {}),
    pickPaths: vi.fn(async (): Promise<string[]> => []),
    openGlobalConfig: vi.fn(),
    readGlobalConfig: vi.fn(() => ({ contents: '', path: '/p', exists: false })),
    writeGlobalConfig: vi.fn(() => ({ ok: true, path: '/p' })),
}));
vi.mock('../editor-actions', () => editorActionsMock);

const inputDialogMock = vi.hoisted(() => ({
    showInputDialog: vi.fn(async () => null as string | null),
}));
vi.mock('../input-dialog', () => inputDialogMock);

vi.mock('electron', () => ({
    BrowserWindow: vi.fn(),
}));

import { dispatch, dispatchLocal } from '../router';
import type { RouteContext } from '../router';

function makeCtx(overrides: Partial<RouteContext> = {}): {
    ctx: RouteContext;
    conn: {
        sendRequest: ReturnType<typeof vi.fn>;
        sendNotification: ReturnType<typeof vi.fn>;
    };
    sendToRenderer: ReturnType<typeof vi.fn>;
    chatState: {
        removePendingChat: ReturnType<typeof vi.fn>;
        addOrUpdateEntry: ReturnType<typeof vi.fn>;
        hasEntry: ReturnType<typeof vi.fn>;
        getEntry: ReturnType<typeof vi.fn>;
        setTitle: ReturnType<typeof vi.fn>;
        selectedChatId: string | null;
        expectBackgroundOpen: ReturnType<typeof vi.fn>;
        clearBackgroundOpens: ReturnType<typeof vi.fn>;
        markAside: ReturnType<typeof vi.fn>;
        setHistoryMeta: ReturnType<typeof vi.fn>;
    };
    mainWindow: {
        isDestroyed: () => boolean;
        webContents: { send: ReturnType<typeof vi.fn> };
    };
} {
    const conn = {
        sendRequest: vi.fn(),
        sendNotification: vi.fn(),
    };
    const sendToRenderer = vi.fn();
    const chatState = {
        removePendingChat: vi.fn(),
        addOrUpdateEntry: vi.fn(),
        // The sidebar already knows the chat called "existing".
        hasEntry: vi.fn((id: string) => id === 'existing'),
        getEntry: vi.fn((_id: string): { title: string; status: string } | undefined => undefined),
        setTitle: vi.fn(),
        selectedChatId: null as string | null,
        expectBackgroundOpen: vi.fn(),
        clearBackgroundOpens: vi.fn(),
        markAside: vi.fn(),
        setHistoryMeta: vi.fn(),
    };
    const mainWindow = {
        isDestroyed: () => false,
        webContents: { send: vi.fn() },
    };
    const ctx = {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        conn: conn as any,
        sendToRenderer,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        mainWindow: mainWindow as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        chatState: chatState as any,
        workspaceFolders: [{ name: 'demo', uri: 'file:///home/user/demo' }],
        ...overrides,
    } as RouteContext;
    return { ctx, conn, sendToRenderer, chatState, mainWindow };
}

describe('router.dispatch', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('returns false and warns for unknown message types', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { ctx } = makeCtx();
        const msg: IpcMessage = { type: 'nope/invented' as never, data: {} };
        const handled = await dispatch(ctx, msg);
        expect(handled).toBe(false);
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('Unhandled message type'),
            'nope/invented',
        );
        warn.mockRestore();
    });

    it('returns true for known message types', async () => {
        const { ctx, conn } = makeCtx();
        conn.sendRequest.mockResolvedValue({ chatId: 'c-1' });
        const handled = await dispatch(ctx, {
            type: 'chat/userPrompt' as never,
            data: { prompt: 'hi' },
        });
        expect(handled).toBe(true);
    });

    describe('chat/userPrompt', () => {
        it('sends chat/prompt request and treats missing chatId as a new chat', async () => {
            const { ctx, conn, sendToRenderer, chatState } = makeCtx();
            conn.sendRequest.mockResolvedValue({ chatId: 'new-chat-1' });

            await dispatch(ctx, {
                type: 'chat/userPrompt' as never,
                data: { prompt: 'Hello world', model: 'm', agent: 'a' },
            });

            expect(conn.sendRequest).toHaveBeenCalledOnce();
            const [method, params] = conn.sendRequest.mock.calls[0];
            // Method is the RequestType wrapper; its method string is on .method
            expect(method?.method ?? method).toBe('chat/prompt');
            expect(params).toMatchObject({
                message: 'Hello world',
                model: 'm',
                agent: 'a',
            });
            expect(sendToRenderer).toHaveBeenCalledWith('chat/newChat', { id: 'new-chat-1' });

            expect(chatState.removePendingChat).toHaveBeenCalledOnce();
            expect(chatState.addOrUpdateEntry).toHaveBeenCalledWith('new-chat-1', {
                title: 'Hello world',
                status: 'generating',
            });
            expect(chatState.selectedChatId).toBe('new-chat-1');
        });

        it('truncates long titles at 50 chars + ellipsis', async () => {
            const { ctx, conn, chatState } = makeCtx();
            conn.sendRequest.mockResolvedValue({ chatId: 'c-2' });

            const long = 'x'.repeat(120);
            await dispatch(ctx, {
                type: 'chat/userPrompt' as never,
                data: { prompt: long },
            });

            const [, partial] = chatState.addOrUpdateEntry.mock.calls[0];
            expect(partial.title).toHaveLength(51); // 50 + ellipsis
            expect(partial.title.endsWith('…')).toBe(true);
        });

        it('treats an up-front chat id the sidebar does not know yet as a new chat', async () => {
            const { ctx, conn, chatState } = makeCtx();
            conn.sendRequest.mockResolvedValue({ chatId: 'minted-by-webview' });

            await dispatch(ctx, {
                type: 'chat/userPrompt' as never,
                data: { chatId: 'minted-by-webview', prompt: '/costs' },
            });

            expect(chatState.removePendingChat).toHaveBeenCalledOnce();
            expect(chatState.addOrUpdateEntry).toHaveBeenCalledWith('minted-by-webview', {
                title: '/costs',
                status: 'generating',
            });
        });

        it('marks a new chat idle when the server handled the prompt on the spot', async () => {
            const { ctx, conn, chatState } = makeCtx();
            conn.sendRequest.mockResolvedValue({ chatId: 'cmd-chat', status: 'idle' });

            await dispatch(ctx, {
                type: 'chat/userPrompt' as never,
                data: { prompt: '/costs' },
            });

            expect(chatState.addOrUpdateEntry).toHaveBeenCalledWith('cmd-chat', { title: '/costs', status: 'idle' });
        });

        it('keeps the status the server announced before answering, only naming the chat', async () => {
            const { ctx, conn, chatState } = makeCtx();
            // chat/opened + chat/statusChanged(idle) arrive before the response.
            conn.sendRequest.mockImplementation(async () => {
                chatState.getEntry.mockImplementation((id: string) =>
                    id === 'minted' ? { title: 'New Chat', status: 'idle' } : undefined);
                return { chatId: 'minted', status: 'prompting' };
            });

            await dispatch(ctx, {
                type: 'chat/userPrompt' as never,
                data: { chatId: 'minted', prompt: '/costs' },
            });

            expect(chatState.addOrUpdateEntry).not.toHaveBeenCalled();
            expect(chatState.setTitle).toHaveBeenCalledWith('minted', '/costs');
        });

        it('keeps a title the server already gave the new chat', async () => {
            const { ctx, conn, chatState } = makeCtx();
            conn.sendRequest.mockImplementation(async () => {
                chatState.getEntry.mockReturnValue({ title: 'Fixing the build', status: 'running' });
                return { chatId: 'minted', status: 'prompting' };
            });

            await dispatch(ctx, {
                type: 'chat/userPrompt' as never,
                data: { chatId: 'minted', prompt: 'fix the build please' },
            });

            expect(chatState.setTitle).not.toHaveBeenCalled();
            expect(chatState.addOrUpdateEntry).not.toHaveBeenCalled();
        });

        it('does not touch the sidebar when chatId is provided (existing chat)', async () => {
            const { ctx, conn, chatState } = makeCtx();
            conn.sendRequest.mockResolvedValue({ chatId: 'existing' });

            await dispatch(ctx, {
                type: 'chat/userPrompt' as never,
                data: { chatId: 'existing', prompt: 'follow-up' },
            });

            expect(chatState.removePendingChat).not.toHaveBeenCalled();
            expect(chatState.addOrUpdateEntry).not.toHaveBeenCalled();
            expect(chatState.selectedChatId).toBe('existing');
        });
    });

    describe('dispatchLocal (no server needed)', () => {
        function makeLocalCtx() {
            const sendToRenderer = vi.fn();
            const mainWindow = { isDestroyed: () => false };
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            return { ctx: { sendToRenderer, mainWindow: mainWindow as any }, sendToRenderer, mainWindow };
        }

        it('reads and writes the global config file without any connection', () => {
            const { ctx, sendToRenderer: send } = makeLocalCtx();
            expect(dispatchLocal(ctx, { type: 'editor/readGlobalConfig' as never, data: { requestId: 'r-1' } })).toBe(true);
            expect(send).toHaveBeenCalledWith('editor/readGlobalConfig', { contents: '', path: '/p', exists: false, requestId: 'r-1' });

            expect(dispatchLocal(ctx, { type: 'editor/writeGlobalConfig' as never, data: { requestId: 'r-2', contents: '{}' } })).toBe(true);
            expect(editorActionsMock.writeGlobalConfig).toHaveBeenCalledWith({ contents: '{}' });
            expect(send).toHaveBeenCalledWith('editor/writeGlobalConfig', { ok: true, path: '/p', requestId: 'r-2' });

            expect(dispatchLocal(ctx, { type: 'editor/openGlobalConfig' as never, data: {} })).toBe(true);
            expect(editorActionsMock.openGlobalConfig).toHaveBeenCalled();
        });

        it('saves an image of the chat from the main window, without any connection', () => {
            const { ctx, mainWindow } = makeLocalCtx();
            const data = { base64: 'iVBORw0KGgo=', mediaType: 'image/png', defaultName: 'eca-image-20250101-120000.png' };

            expect(dispatchLocal(ctx, { type: 'editor/saveImage', data })).toBe(true);

            expect(editorActionsMock.saveImage).toHaveBeenCalledWith(mainWindow, data);
        });

        it('logs, rather than leaves unhandled, a save that fails', async () => {
            const error = vi.spyOn(console, 'error').mockImplementation(() => {});
            editorActionsMock.saveImage.mockRejectedValueOnce(new Error('dialog gone'));
            const { ctx } = makeLocalCtx();

            dispatchLocal(ctx, { type: 'editor/saveImage', data: { base64: 'AA==', mediaType: 'image/png' } });
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(error).toHaveBeenCalledWith('[Router] Error handling editor/saveImage:', expect.any(Error));
            error.mockRestore();
        });

        it('editor/pickPaths answers with the picked paths, starting in the workspace', async () => {
            const root = path.resolve('/w');
            editorActionsMock.pickPaths.mockResolvedValueOnce([path.join(root, 'a.ts'), path.join(root, 'b.ts')]);
            const { ctx, sendToRenderer: send, mainWindow } = makeLocalCtx();
            expect(dispatchLocal(ctx, { type: 'editor/pickPaths', data: { requestId: 'p-1', kind: 'files', defaultUri: pathToFileURL(root).href } })).toBe(true);
            await vi.waitFor(() => expect(send).toHaveBeenCalledWith('editor/pickPaths', { requestId: 'p-1', paths: [path.join(root, 'a.ts'), path.join(root, 'b.ts')] }));
            expect(editorActionsMock.pickPaths).toHaveBeenCalledWith(mainWindow, { kind: 'files', defaultPath: root });

            editorActionsMock.pickPaths.mockResolvedValueOnce([]);
            dispatchLocal(ctx, { type: 'editor/pickPaths', data: { requestId: 'p-2', kind: 'folder' } });
            await vi.waitFor(() => expect(send).toHaveBeenCalledWith('editor/pickPaths', { requestId: 'p-2', paths: [] }));
            expect(editorActionsMock.pickPaths).toHaveBeenLastCalledWith(mainWindow, { kind: 'folder' });
        });

        it('declines anything that needs a server', () => {
            expect(dispatchLocal(makeLocalCtx().ctx, { type: 'chat/userPrompt' as never, data: {} })).toBe(false);
        });
    });

    describe('chat/queryContext', () => {
        it('forwards the server result', async () => {
            const { ctx, conn, sendToRenderer } = makeCtx();
            conn.sendRequest.mockResolvedValue({
                contexts: [{ id: 'x' }],
                requestId: 'r-1',
            });
            await dispatch(ctx, {
                type: 'chat/queryContext' as never,
                data: { query: 'foo', requestId: 'r-1' },
            });
            expect(sendToRenderer).toHaveBeenCalledWith('chat/queryContext', {
                contexts: [{ id: 'x' }],
                requestId: 'r-1',
            });
        });

        it('returns an empty result when the server throws', async () => {
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const { ctx, conn, sendToRenderer } = makeCtx();
            conn.sendRequest.mockRejectedValue(new Error('boom'));

            await dispatch(ctx, {
                type: 'chat/queryContext' as never,
                data: { requestId: 'r-2' },
            });

            expect(sendToRenderer).toHaveBeenCalledWith('chat/queryContext', {
                contexts: [],
                requestId: 'r-2',
            });
            warn.mockRestore();
        });
    });

    describe('chat/clearChat', () => {
        it('asks the server to clear the messages, not just the screen', async () => {
            const { ctx, conn } = makeCtx();
            conn.sendRequest.mockResolvedValue({});
            const handled = await dispatch(ctx, {
                type: 'chat/clearChat' as never,
                data: { chatId: 'c-9', stray: true },
            });
            expect(handled).toBe(true);
            expect(conn.sendRequest).toHaveBeenCalledOnce();
            const [method, params] = conn.sendRequest.mock.calls[0];
            expect(method?.method ?? method).toBe('chat/clear');
            expect(params).toEqual({ chatId: 'c-9', messages: true });
        });
    });

    describe('chat/rollback, chat/fork and chat/inlinePrompt answers', () => {
        it('answers a rollback the webview waits for, error included', async () => {
            const { ctx, conn, sendToRenderer } = makeCtx();
            conn.sendRequest.mockResolvedValue({ error: { code: 'content_not_found', message: 'No message' } });
            await dispatch(ctx, { type: 'chat/rollback' as never, data: { chatId: 'c', contentId: 'u1', include: ['tools'], requestId: 'r1' } });
            const [method, params] = conn.sendRequest.mock.calls[0];
            expect(method?.method ?? method).toBe('chat/rollback');
            expect(params).toMatchObject({ chatId: 'c', contentId: 'u1', include: ['tools'] });
            expect(sendToRenderer).toHaveBeenCalledWith('chat/rollback', expect.objectContaining({
                requestId: 'r1', error: { code: 'content_not_found', message: 'No message' },
            }));
        });

        it('forks in the background and answers with the new chat', async () => {
            const { ctx, conn, sendToRenderer, chatState } = makeCtx();
            conn.sendRequest.mockResolvedValue({ chatId: 'fork-1' });
            await dispatch(ctx, { type: 'chat/fork' as never, data: { chatId: 'c', contentId: 'u2', requestId: 'r2' } });
            expect(chatState.expectBackgroundOpen).toHaveBeenCalledOnce();
            expect(chatState.clearBackgroundOpens).toHaveBeenCalledOnce();
            expect(sendToRenderer).toHaveBeenCalledWith('chat/fork', expect.objectContaining({ chatId: 'fork-1', requestId: 'r2' }));
        });

        it('a fork without requestId (from a flag) still opens like before', async () => {
            const { ctx, conn, sendToRenderer, chatState } = makeCtx();
            conn.sendRequest.mockResolvedValue({ chatId: 'fork-2' });
            await dispatch(ctx, { type: 'chat/fork' as never, data: { chatId: 'c', contentId: 'f1' } });
            expect(chatState.expectBackgroundOpen).not.toHaveBeenCalled();
            expect(sendToRenderer).not.toHaveBeenCalled();
        });

        it('sends a side question as an inline prompt, marking its chat as an aside', async () => {
            const { ctx, conn, sendToRenderer, chatState } = makeCtx();
            conn.sendRequest.mockResolvedValue({ chatId: 'aside-1', status: 'prompting' });
            const data = { chatId: 'aside-1', sourceChatId: 'c', message: 'How does X work?', requestId: 'r3' };
            await dispatch(ctx, { type: 'chat/inlinePrompt' as never, data });
            expect(chatState.markAside).toHaveBeenCalledWith('aside-1');
            const [method, params] = conn.sendRequest.mock.calls[0];
            expect(method?.method ?? method).toBe('chat/inlinePrompt');
            expect(params).toMatchObject({ chatId: 'aside-1', sourceChatId: 'c', message: 'How does X work?' });
            expect(sendToRenderer).toHaveBeenCalledWith('chat/inlinePrompt', expect.objectContaining({ requestId: 'r3' }));
        });
    });

    describe('long chats: chat/open and chat/history', () => {
        const meta = { total: 1200, returned: 50, beforeCursor: 'b50', afterCursor: null, compactionCursor: null };

        it('opens a chat with its newest page and tells the webview where it sits', async () => {
            const { ctx, conn, sendToRenderer, chatState } = makeCtx();
            conn.sendRequest.mockResolvedValue({ found: true, chatId: 'c', meta });
            await dispatch(ctx, { type: 'chat/open' as never, data: { chatId: 'c', requestId: 'r1' } });
            const [method, params] = conn.sendRequest.mock.calls[0];
            expect(method?.method ?? method).toBe('chat/open');
            expect(params).toEqual({ chatId: 'c', limit: 50 });
            expect(chatState.setHistoryMeta).toHaveBeenCalledWith('c', meta);
            expect(sendToRenderer).toHaveBeenCalledWith('chat/historyMeta', { chatId: 'c', meta });
            expect(sendToRenderer).toHaveBeenCalledWith('chat/open', expect.objectContaining({ requestId: 'r1', found: true, meta }));
        });

        it('passes the window the webview asks for', async () => {
            const { ctx, conn } = makeCtx();
            conn.sendRequest.mockResolvedValue({ found: true });
            await dispatch(ctx, { type: 'chat/open' as never, data: { chatId: 'c', limit: 20, before: 'x', requestId: 'r1' } });
            expect(conn.sendRequest.mock.calls[0][1]).toEqual({ chatId: 'c', limit: 20, before: 'x' });
        });

        it('forwards a page request and its answer, errors included', async () => {
            const { ctx, conn, sendToRenderer } = makeCtx();
            const contents = [{ chatId: 'c', role: 'user', content: { type: 'text', text: 'old', contentId: 'u1' } }];
            conn.sendRequest.mockResolvedValueOnce({ contents, meta });
            await dispatch(ctx, { type: 'chat/history' as never, data: { chatId: 'c', before: 'b100', limit: 50, requestId: 'h1' } });
            const [method, params] = conn.sendRequest.mock.calls[0];
            expect(method?.method ?? method).toBe('chat/history');
            expect(params).toMatchObject({ chatId: 'c', before: 'b100', limit: 50 });
            expect(sendToRenderer).toHaveBeenCalledWith('chat/history', { contents, meta, requestId: 'h1' });

            conn.sendRequest.mockResolvedValueOnce({ error: { code: 'cursor_expired', message: 'Stale' } });
            await dispatch(ctx, { type: 'chat/history' as never, data: { chatId: 'c', before: 'gone', requestId: 'h2' } });
            expect(sendToRenderer).toHaveBeenCalledWith('chat/history', { error: { code: 'cursor_expired', message: 'Stale' }, requestId: 'h2' });
        });
    });

    describe('fire-and-forget notifications', () => {
        it('chat/promptStop sends a notification with chatId only', async () => {
            const { ctx, conn } = makeCtx();
            await dispatch(ctx, {
                type: 'chat/promptStop' as never,
                data: { chatId: 'x', extraneous: 1 },
            });
            expect(conn.sendNotification).toHaveBeenCalledOnce();
            const [method, params] = conn.sendNotification.mock.calls[0];
            expect(method?.method ?? method).toBe('chat/promptStop');
            expect(params).toEqual({ chatId: 'x' });
        });

        it('mcp/startServer forwards the name', async () => {
            const { ctx, conn } = makeCtx();
            await dispatch(ctx, {
                type: 'mcp/startServer' as never,
                data: { name: 'my-server', other: 'ignored' },
            });
            const [method, params] = conn.sendNotification.mock.calls[0];
            expect(method?.method ?? method).toBe('mcp/startServer');
            expect(params).toEqual({ name: 'my-server' });
        });
    });

    describe('editor/readInput', () => {
        it('shows the dialog and replies with editor/readInputResponse when no requestId (ProvidersTab flow)', async () => {
            const { ctx, sendToRenderer } = makeCtx();
            inputDialogMock.showInputDialog.mockResolvedValue('OAuth');

            const handled = await dispatch(ctx, {
                type: 'editor/readInput' as never,
                data: {
                    title: 'Choose login method',
                    placeholder: 'Select a method...',
                    options: ['OAuth', 'API Key'],
                },
            });

            expect(handled).toBe(true);
            expect(inputDialogMock.showInputDialog).toHaveBeenCalledOnce();
            const [parent, opts] = inputDialogMock.showInputDialog.mock.calls[0] as unknown[];
            expect(parent).toBe(ctx.mainWindow);
            expect(opts).toEqual({
                title: 'Choose login method',
                placeholder: 'Select a method...',
                options: ['OAuth', 'API Key'],
                password: undefined,
            });
            expect(sendToRenderer).toHaveBeenCalledWith('editor/readInputResponse', {
                value: 'OAuth',
            });
        });

        it('replies with editor/readInput echoing requestId when present (ChatPrompt flow)', async () => {
            const { ctx, sendToRenderer } = makeCtx();
            inputDialogMock.showInputDialog.mockResolvedValue('arg-value');

            await dispatch(ctx, {
                type: 'editor/readInput' as never,
                data: { message: 'Provide the arg', requestId: 'r-42' },
            });

            const [, opts] = inputDialogMock.showInputDialog.mock.calls[0] as unknown[];
            // `message` is used as the title fallback
            expect((opts as { title?: string }).title).toBe('Provide the arg');
            expect(sendToRenderer).toHaveBeenCalledWith('editor/readInput', {
                requestId: 'r-42',
                value: 'arg-value',
            });
        });

        it('propagates null (cancelled dialog)', async () => {
            const { ctx, sendToRenderer } = makeCtx();
            inputDialogMock.showInputDialog.mockResolvedValue(null);

            await dispatch(ctx, {
                type: 'editor/readInput' as never,
                data: { title: 'API key', password: true },
            });

            expect(sendToRenderer).toHaveBeenCalledWith('editor/readInputResponse', {
                value: null,
            });
        });
    });

    describe('mcp/addServer', () => {
        it('forwards only provided fields and surfaces error via sendToRenderer', async () => {
            const { ctx, conn, sendToRenderer } = makeCtx();
            conn.sendRequest.mockRejectedValue(new Error('addServer boom'));

            await dispatch(ctx, {
                type: 'mcp/addServer' as never,
                data: {
                    name: 'srv',
                    command: 'node',
                    args: ['x.js'],
                    requestId: 'r-7',
                    // extras that should NOT end up in params:
                    banana: 'nope',
                },
            });

            // One of the sendToRenderer calls should be the error envelope
            const errCall = sendToRenderer.mock.calls.find(
                (c) => c[0] === 'mcp/addServer' && (c[1] as Record<string, unknown>).error,
            );
            expect(errCall).toBeTruthy();
            expect((errCall![1] as Record<string, unknown>).requestId).toBe('r-7');
        });
    });

    describe('providers/*', () => {
        it('forwards the server result with the webview requestId', async () => {
            const { ctx, conn, sendToRenderer } = makeCtx();
            conn.sendRequest.mockResolvedValue({ action: 'authorize', url: 'https://auth.example.com', message: 'm' });

            await dispatch(ctx, {
                type: 'providers/login' as never,
                data: { provider: 'openai', method: 'pro', requestId: 'r-1' },
            });

            expect(conn.sendRequest).toHaveBeenCalledWith(
                expect.objectContaining({ method: 'providers/login' }),
                { provider: 'openai', method: 'pro', requestId: 'r-1' },
            );
            expect(sendToRenderer).toHaveBeenCalledWith('providers/login', {
                action: 'authorize',
                url: 'https://auth.example.com',
                message: 'm',
                requestId: 'r-1',
            });
        });

        it.each(['providers/list', 'providers/login', 'providers/loginInput', 'providers/logout'])(
            '%s answers a server error right away instead of leaving the webview waiting',
            async (type) => {
                const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
                const { ctx, conn, sendToRenderer } = makeCtx();
                // What the ECA server answers when it can't listen for the OAuth callback.
                conn.sendRequest.mockRejectedValue(
                    Object.assign(new Error('Could not listen on port 1455 for the OAuth callback (Address already in use).'), { code: -32001 }),
                );

                await dispatch(ctx, { type: type as never, data: { provider: 'openai', requestId: 'r-2' } });

                expect(sendToRenderer).toHaveBeenCalledWith(type, {
                    requestId: 'r-2',
                    error: {
                        code: 'rpc_error',
                        message: 'Could not listen on port 1455 for the OAuth callback (Address already in use).',
                    },
                });
                warn.mockRestore();
            },
        );

        it('falls back to a generic message when the error has none', async () => {
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const { ctx, conn, sendToRenderer } = makeCtx();
            conn.sendRequest.mockRejectedValue(new Error(''));

            await dispatch(ctx, { type: 'providers/login' as never, data: { requestId: 'r-3' } });

            expect(sendToRenderer).toHaveBeenCalledWith('providers/login', {
                requestId: 'r-3',
                error: { code: 'rpc_error', message: 'Unknown error' },
            });
            warn.mockRestore();
        });
    });

    describe('audio/transcribe', () => {
        const recording = { chatId: 'c-1', model: 'openai/gpt-5', audio: 'UklGRg==', mimeType: 'audio/wav', requestId: 'r-1' };

        it('sends the recording to the server and the transcript back to the webview', async () => {
            const { ctx, conn, sendToRenderer } = makeCtx();
            conn.sendRequest.mockResolvedValue({ text: 'Refactor the login handler.', provider: 'openai' });

            await dispatch(ctx, { type: 'audio/transcribe', data: recording });

            expect(conn.sendRequest).toHaveBeenCalledWith(
                expect.objectContaining({ method: 'audio/transcribe' }),
                recording,
            );
            expect(sendToRenderer).toHaveBeenCalledWith('audio/transcribe', {
                text: 'Refactor the login handler.',
                provider: 'openai',
                requestId: 'r-1',
            });
        });

        it('answers the server error the user should see', async () => {
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const { ctx, conn, sendToRenderer } = makeCtx();
            conn.sendRequest.mockRejectedValue(new Error('Your anthropic login can\'t transcribe audio.'));

            await dispatch(ctx, { type: 'audio/transcribe', data: recording });

            expect(sendToRenderer).toHaveBeenCalledWith('audio/transcribe', {
                requestId: 'r-1',
                error: { code: 'rpc_error', message: 'Your anthropic login can\'t transcribe audio.' },
            });
            warn.mockRestore();
        });
    });
});
