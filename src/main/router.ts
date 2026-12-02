// ============================================================
// Message router — data-driven dispatch replacing the switch
// ============================================================

import type { BrowserWindow } from 'electron';
import { fileURLToPath } from 'url';
import type * as rpc from 'vscode-jsonrpc/node';
import * as rpcTypes from './rpc';
import type { ChatState } from './chat-state';
import { HISTORY_PAGE_SIZE } from './constants';
import * as editorActions from './editor-actions';
import { showInputDialog } from './input-dialog';
import type { IpcMessage, WorkspaceFolder, McpAddServerParams } from './protocol';

type SendFn = (type: string, data: unknown) => void;

interface RouteContext {
    conn: rpc.MessageConnection;
    sendToRenderer: SendFn;
    mainWindow: BrowserWindow;
    chatState: ChatState;
    workspaceFolders: WorkspaceFolder[];
}

// Route handlers receive the raw webview IPC payload as a string-indexed
// bag. Using `any` for the values here is deliberate: the router is a
// dynamic dispatch layer over many heterogeneous message shapes, and
// narrowing per-field would require bespoke types per route (a much
// bigger refactor than this file warrants). Individual handlers cast
// each field to the shape they expect.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RouteHandler = (ctx: RouteContext, data: Record<string, any>) => Promise<void> | void;

/**
 * Forward a webview request to the server and send back its result — or,
 * when the server answers with an error, that error, right away. The webview
 * waits for a reply carrying its `requestId`: without one it sits out a 30s
 * timeout and the user never learns why (e.g. why a provider login failed:
 * the server explains when it can't listen for the OAuth callback).
 */
async function forwardRequest<P, R>(
    ctx: RouteContext,
    type: string,
    request: rpc.RequestType<P, R, void>,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    data: Record<string, any>,
): Promise<void> {
    try {
        const result = await ctx.conn.sendRequest(request, data as P);
        ctx.sendToRenderer(type, { ...result, requestId: data.requestId });
    } catch (err) {
        console.warn(`[Router] ${type} failed:`, err);
        ctx.sendToRenderer(type, {
            requestId: data.requestId,
            error: { code: 'rpc_error', message: (err as Error)?.message || 'Unknown error' },
        });
    }
}

// ── Route table ──

const routes: Record<string, RouteHandler> = {

    // ── Lifecycle ──

    'webview/ready': (_ctx) => {
        // No-op: rehydration is handled by did-finish-load in bridge
    },

    // ── Chat Requests ──

    'chat/userPrompt': async (ctx, data) => {
        // The webview mints the id of a new chat up front, so "new" means
        // "not known yet" — checked before the request, since the server
        // may announce the chat (chat/opened) before answering.
        const isNewChat = !data.chatId || !ctx.chatState.hasEntry(data.chatId as string);
        const promptText = (data.prompt as string) || '';
        const result = await ctx.conn.sendRequest(rpcTypes.chatPrompt, {
            chatId: data.chatId,
            message: data.prompt,
            model: data.model,
            agent: data.agent,
            variant: data.variant,
            trust: data.trust,
            requestId: data.requestId?.toString(),
            contexts: data.contexts,
        });
        ctx.sendToRenderer('chat/newChat', { id: result.chatId });

        if (isNewChat && result.chatId) {
            // Replace the pending "New Chat" placeholder with the real entry
            ctx.chatState.removePendingChat();
            const title = promptText.length > 50
                ? promptText.substring(0, 50) + '…'
                : (promptText || 'New Chat');
            const announced = ctx.chatState.getEntry(result.chatId);
            if (announced) {
                // The server already announced the chat (chat/opened, then
                // usually its status — e.g. `idle` right away for a local
                // command): keep that status, only name it if still unnamed.
                if (!announced.title || announced.title === 'New Chat') {
                    ctx.chatState.setTitle(result.chatId, title);
                }
            } else {
                // Only a prompt the server is answering streams; commands
                // handled on the spot come back `idle`.
                const streaming = !result.status || result.status === 'prompting';
                ctx.chatState.addOrUpdateEntry(result.chatId, { title, status: streaming ? 'generating' : 'idle' });
            }
        }
        if (result.chatId) {
            ctx.chatState.selectedChatId = result.chatId;
        }
    },

    'chat/queryContext': async (ctx, data) => {
        try {
            const result = await ctx.conn.sendRequest(rpcTypes.chatQueryContext, data);
            ctx.sendToRenderer('chat/queryContext', result);
        } catch (err) {
            console.warn('[Router] chat/queryContext failed, returning empty:', err);
            ctx.sendToRenderer('chat/queryContext', { contexts: [], requestId: data.requestId });
        }
    },

    'chat/queryCommands': async (ctx, data) => {
        try {
            const result = await ctx.conn.sendRequest(rpcTypes.chatQueryCommands, data);
            ctx.sendToRenderer('chat/queryCommands', result);
        } catch (err) {
            console.warn('[Router] chat/queryCommands failed, returning empty:', err);
            ctx.sendToRenderer('chat/queryCommands', { commands: [], requestId: data.requestId });
        }
    },

    'chat/queryFiles': async (ctx, data) => {
        try {
            const result = await ctx.conn.sendRequest(rpcTypes.chatQueryFiles, data);
            ctx.sendToRenderer('chat/queryFiles', result);
        } catch (err) {
            console.warn('[Router] chat/queryFiles failed, returning empty:', err);
            ctx.sendToRenderer('chat/queryFiles', { files: [], requestId: data.requestId });
        }
    },

    'chat/delete': async (ctx, data) => {
        await ctx.conn.sendRequest(rpcTypes.chatDelete, { chatId: data.chatId });
    },

    // "Clear messages": the server drops the history (and its tool calls
    // and remembered approvals) and answers with `chat/cleared`, which also
    // empties this window's replay cache — so reopening the chat or
    // reloading doesn't bring the messages back.
    'chat/clearChat': async (ctx, data) => {
        await ctx.conn.sendRequest(rpcTypes.chatClear, { chatId: data.chatId, messages: true });
    },

    // With a `requestId` the webview waits for the answer (Retry), errors
    // included (`content_not_found`…); without one it doesn't.
    'chat/rollback': async (ctx, data) => {
        if (data.requestId) {
            await forwardRequest(ctx, 'chat/rollback', rpcTypes.chatRollback, data);
            return;
        }
        await ctx.conn.sendRequest(rpcTypes.chatRollback, data);
    },

    'chat/addFlag': async (ctx, data) => {
        await ctx.conn.sendRequest(rpcTypes.chatAddFlag, data);
    },

    'chat/removeFlag': async (ctx, data) => {
        await ctx.conn.sendRequest(rpcTypes.chatRemoveFlag, data);
    },

    // With a `requestId` (Fork on a prompt) the webview gets the new chat's
    // id, and the fork opens in the background: the user stays put.
    'chat/fork': async (ctx, data) => {
        if (data.requestId) {
            ctx.chatState.expectBackgroundOpen();
            try {
                await forwardRequest(ctx, 'chat/fork', rpcTypes.chatFork, data);
            } finally {
                ctx.chatState.clearBackgroundOpens();
            }
            return;
        }
        await ctx.conn.sendRequest(rpcTypes.chatFork, data);
    },

    // "Ask aside": a side question in a chat the webview minted, forked
    // from the chat it was asked in; answered in that chat's side panel.
    'chat/inlinePrompt': async (ctx, data) => {
        if (typeof data.chatId !== 'string' || typeof data.message !== 'string') return;
        ctx.chatState.markAside(data.chatId);
        await forwardRequest(ctx, 'chat/inlinePrompt', rpcTypes.chatInlinePrompt, data);
    },

    'chat/update': async (ctx, data) => {
        await ctx.conn.sendRequest(rpcTypes.chatUpdate, data);
    },

    // ── Chat Notifications (fire-and-forget) ──

    'chat/toolCallApprove': (ctx, data) => {
        ctx.conn.sendNotification(rpcTypes.chatToolCallApprove, data);
    },

    'chat/toolCallReject': (ctx, data) => {
        ctx.conn.sendNotification(rpcTypes.chatToolCallReject, data);
    },

    'chat/promptStop': (ctx, data) => {
        ctx.conn.sendNotification(rpcTypes.chatPromptStop, { chatId: data.chatId });
    },

    'chat/promptSteer': (ctx, data) => {
        ctx.conn.sendNotification(rpcTypes.chatPromptSteer, data);
    },

    'chat/promptSteerRemove': (ctx, data) => {
        ctx.conn.sendNotification(rpcTypes.chatPromptSteerRemove, { chatId: data.chatId });
    },

    'chat/selectedModelChanged': (ctx, data) => {
        ctx.conn.sendNotification(rpcTypes.chatSelectedModelChanged, data);
    },

    'chat/selectedAgentChanged': (ctx, data) => {
        ctx.conn.sendNotification(rpcTypes.chatSelectedAgentChanged, data);
    },

    // ── MCP ──

    'mcp/startServer': (ctx, data) => {
        ctx.conn.sendNotification(rpcTypes.mcpStartServer, { name: data.name });
    },

    'mcp/stopServer': (ctx, data) => {
        ctx.conn.sendNotification(rpcTypes.mcpStopServer, { name: data.name });
    },

    'mcp/connectServer': (ctx, data) => {
        ctx.conn.sendNotification(rpcTypes.mcpConnectServer, { name: data.name });
    },

    'mcp/logoutServer': (ctx, data) => {
        ctx.conn.sendNotification(rpcTypes.mcpLogoutServer, { name: data.name });
    },

    'mcp/disableServer': (ctx, data) => {
        ctx.conn.sendNotification(rpcTypes.mcpDisableServer, { name: data.name });
    },

    'mcp/enableServer': (ctx, data) => {
        ctx.conn.sendNotification(rpcTypes.mcpEnableServer, { name: data.name });
    },

    'mcp/updateServer': async (ctx, data) => {
        const result = await ctx.conn.sendRequest(rpcTypes.mcpUpdateServer, {
            name: data.name,
            ...(data.command !== undefined && { command: data.command }),
            ...(data.args !== undefined && { args: data.args }),
            ...(data.url !== undefined && { url: data.url }),
            ...(data.env !== undefined && { env: data.env }),
            ...(data.headers !== undefined && { headers: data.headers }),
        });
        ctx.sendToRenderer('mcp/updateServer', { requestId: data.requestId, ...result });
    },

    'mcp/addServer': async (ctx, data) => {
        const params: Record<string, unknown> = { name: data.name };
        // Forward only fields the caller provided; the server accepts a
        // stdio/HTTP union and enforces exclusivity.
        for (const k of ['command', 'args', 'env', 'url', 'headers',
                          'clientId', 'clientSecret', 'oauthPort',
                          'disabled', 'scope', 'workspaceUri'] as const) {
            if (data[k] !== undefined) params[k] = data[k];
        }
        try {
            // Assembled above to match the McpAddServerParams shape. TS
            // can't prove the union-of-transports invariant structurally,
            // so we go through `unknown` rather than direct-cast from
            // Record<string, unknown>.
            const result = await ctx.conn.sendRequest(
                rpcTypes.mcpAddServer,
                params as unknown as McpAddServerParams,
            );
            ctx.sendToRenderer('mcp/addServer', { requestId: data.requestId, ...result });
        } catch (err) {
            ctx.sendToRenderer('mcp/addServer', {
                requestId: data.requestId,
                error: { code: 'rpc_error', message: (err as Error).message ?? 'Unknown error' },
            });
        }
    },

    'mcp/removeServer': async (ctx, data) => {
        try {
            const result = await ctx.conn.sendRequest(rpcTypes.mcpRemoveServer, { name: data.name });
            ctx.sendToRenderer('mcp/removeServer', { requestId: data.requestId, ...result });
        } catch (err) {
            ctx.sendToRenderer('mcp/removeServer', {
                requestId: data.requestId,
                error: { code: 'rpc_error', message: (err as Error).message ?? 'Unknown error' },
            });
        }
    },

    // ── Chat resume picker ──
    //
    // The embedded eca-webview's resume picker calls these two
    // messages: `chat/list` to populate the picker, then `chat/open`
    // when the user picks a chat. The server's `chat/open` emits
    // `chat/cleared` → `chat/opened` → N × `chat/contentReceived` →
    // `config/updated` notifications BEFORE returning — those are
    // already wired in `bridge.ts:onNotification` and forwarded to
    // BOTH the renderer's native sidebar AND the embedded webview,
    // so the two surfaces converge on the same selected chat. Note:
    // the main process also uses these RPCs internally for the
    // native sidebar (`loadSessionChats` and `selectChatInSession`
    // in bridge.ts); a webview-side picker click will trigger the
    // same notification cascade and update both UIs.

    'chat/list': async (ctx, data) => {
        try {
            const result = await ctx.conn.sendRequest(rpcTypes.chatList, {
                limit: data.limit,
                sortBy: data.sortBy,
            });
            ctx.sendToRenderer('chat/list', { ...result, requestId: data.requestId });
        } catch (err) {
            ctx.sendToRenderer('chat/list', {
                requestId: data.requestId,
                error: { code: 'rpc_error', message: (err as Error).message ?? 'Unknown error' },
            });
        }
    },

    // The newest messages only (older ones are paged with chat/history),
    // unless the webview asks for another window.
    'chat/open': async (ctx, data) => {
        try {
            const windowed = data.limit !== undefined || data.before !== undefined || data.after !== undefined;
            const result = await ctx.conn.sendRequest(rpcTypes.chatOpen, {
                chatId: data.chatId,
                ...(windowed
                    ? {
                        ...(typeof data.limit === 'number' ? { limit: data.limit } : {}),
                        ...(typeof data.before === 'string' ? { before: data.before } : {}),
                        ...(typeof data.after === 'string' ? { after: data.after } : {}),
                    }
                    : { limit: HISTORY_PAGE_SIZE }),
            });
            if (result?.found && result.meta && typeof data.chatId === 'string') {
                ctx.chatState.setHistoryMeta(data.chatId, result.meta);
                ctx.sendToRenderer('chat/historyMeta', { chatId: data.chatId, meta: result.meta });
            }
            ctx.sendToRenderer('chat/open', { ...result, requestId: data.requestId });
        } catch (err) {
            ctx.sendToRenderer('chat/open', {
                requestId: data.requestId,
                error: { code: 'rpc_error', message: (err as Error).message ?? 'Unknown error' },
            });
        }
    },

    // A page of a chat's history (older messages, as the reader scrolls up).
    'chat/history': (ctx, data) => forwardRequest(ctx, 'chat/history', rpcTypes.chatHistory, {
        chatId: data.chatId,
        ...(typeof data.limit === 'number' ? { limit: data.limit } : {}),
        ...(typeof data.before === 'string' ? { before: data.before } : {}),
        ...(typeof data.after === 'string' ? { after: data.after } : {}),
        requestId: data.requestId,
    }),

    // ── Providers ──

    'providers/list': (ctx, data) => forwardRequest(ctx, 'providers/list', rpcTypes.providersList, data),

    'providers/login': (ctx, data) => forwardRequest(ctx, 'providers/login', rpcTypes.providersLogin, data),

    'providers/loginInput': (ctx, data) => forwardRequest(ctx, 'providers/loginInput', rpcTypes.providersLoginInput, data),

    'providers/logout': (ctx, data) => forwardRequest(ctx, 'providers/logout', rpcTypes.providersLogout, data),

    // ── Audio (voice dictation: the webview records, the server transcribes) ──

    'audio/transcribe': (ctx, data) => forwardRequest(ctx, 'audio/transcribe', rpcTypes.audioTranscribe, data),

    // ── Background Jobs ──

    'jobs/list': async (ctx, data) => {
        const result = await ctx.conn.sendRequest(rpcTypes.jobsList, {});
        ctx.sendToRenderer('jobs/list', { ...result, requestId: data.requestId });
    },

    'jobs/readOutput': async (ctx, data) => {
        const result = await ctx.conn.sendRequest(rpcTypes.jobsReadOutput, { jobId: data.jobId });
        ctx.sendToRenderer('jobs/readOutput', { ...result, requestId: data.requestId });
    },

    'jobs/kill': async (ctx, data) => {
        const result = await ctx.conn.sendRequest(rpcTypes.jobsKill, { jobId: data.jobId });
        ctx.sendToRenderer('jobs/kill', { ...result, requestId: data.requestId });
    },

    // ── Editor actions (desktop-only, not routed to server) ──
    // (Files the chat names — editor/openFile, readFile, statPaths,
    // revealFile — are file-links.ts', served before any server check.)

    'editor/openUrl': (_ctx, data) => {
        editorActions.openUrl({ url: data.url as string });
    },

    'editor/readInput': async (ctx, data) => {
        // Serves both webview flows: ProvidersTab login (title/options/
        // password, no requestId — expects `editor/readInputResponse`)
        // and ChatPrompt command args ({message, requestId} via
        // webviewSendAndGet — expects `editor/readInput` echoing the
        // requestId). Mirrors eca-vscode's showInputBox handler.
        const value = await showInputDialog(ctx.mainWindow, {
            title: (data.title as string | undefined)
                ?? (data.message as string | undefined),
            placeholder: data.placeholder as string | undefined,
            options: data.options as string[] | undefined,
            password: data.password as boolean | undefined,
        });
        if (data.requestId !== undefined) {
            ctx.sendToRenderer('editor/readInput', { requestId: data.requestId, value });
        } else {
            ctx.sendToRenderer('editor/readInputResponse', { value });
        }
    },

    'editor/saveFile': async (ctx, data) => {
        await editorActions.saveFile(ctx.mainWindow, {
            content: data.content as string,
            defaultName: data.defaultName as string | undefined,
        });
    },

    // Always answered: a refused image (too big, couldn't be written) is
    // told to the chat at once, instead of it waiting for its timeout.
    'editor/saveClipboardImage': (ctx, data) => {
        const result = editorActions.saveClipboardImage({
            base64Data: data.base64Data as string,
            mimeType: data.mimeType as string,
            requestId: data.requestId as string,
        });
        ctx.sendToRenderer('editor/saveClipboardImage', result);
    },

    'editor/toggleSidebar': (ctx) => {
        if (!ctx.mainWindow.isDestroyed()) {
            ctx.mainWindow.webContents.send('sidebar-toggle');
        }
    },

};

// Messages that need no ECA server at all — the global config file
// (Settings › Config file) and saving the chat's images: served even
// without a workspace, and never worth waking a sleeping one for.
interface LocalRouteContext {
    sendToRenderer: SendFn;
    mainWindow: BrowserWindow;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type LocalRouteHandler = (ctx: LocalRouteContext, data: Record<string, any>) => Promise<void> | void;

const localRoutes: Record<string, LocalRouteHandler> = {
    'editor/openGlobalConfig': () => {
        editorActions.openGlobalConfig();
    },

    'editor/readGlobalConfig': (ctx, data) => {
        const result = editorActions.readGlobalConfig();
        ctx.sendToRenderer('editor/readGlobalConfig', {
            ...result,
            requestId: data.requestId,
        });
    },

    'editor/writeGlobalConfig': (ctx, data) => {
        const result = editorActions.writeGlobalConfig({
            contents: (data.contents as string) ?? '',
        });
        ctx.sendToRenderer('editor/writeGlobalConfig', {
            ...result,
            requestId: data.requestId,
        });
    },

    // "+ Add context › Files / Folder from your computer…": the paths picked
    // (none when cancelled), the dialog starting in the chat's workspace.
    'editor/pickPaths': async (ctx, data) => {
        let defaultPath: string | undefined;
        if (typeof data.defaultUri === 'string' && data.defaultUri.startsWith('file:')) {
            try { defaultPath = fileURLToPath(data.defaultUri); } catch { defaultPath = undefined; }
        }
        const paths = await editorActions.pickPaths(ctx.mainWindow, {
            kind: data.kind === 'folder' ? 'folder' : 'files',
            ...(defaultPath ? { defaultPath } : {}),
        });
        ctx.sendToRenderer('editor/pickPaths', { requestId: data.requestId, paths });
    },

    // An image of the chat, e.g. the one `view_image` read: the chat still
    // shows it once its workspace sleeps.
    'editor/saveImage': (ctx, data) => editorActions.saveImage(ctx.mainWindow, {
        base64: data.base64 as string,
        mediaType: data.mediaType as string,
        defaultName: data.defaultName as string | undefined,
    }),
};

// ── Public API ──

/** Handles a server-independent message; false when it isn't one. */
export function dispatchLocal(ctx: LocalRouteContext, message: IpcMessage): boolean {
    const handler = localRoutes[message.type];
    if (!handler) return false;
    Promise.resolve(handler(ctx, message.data || {})).catch((err: unknown) => {
        console.error(`[Router] Error handling ${message.type}:`, err);
    });
    return true;
}

/**
 * Dispatches an IPC message to the appropriate handler.
 * Returns false if no handler was found, true otherwise.
 */
export async function dispatch(ctx: RouteContext, message: IpcMessage): Promise<boolean> {
    const handler = routes[message.type];
    if (!handler) {
        console.warn('[Router] Unhandled message type:', message.type);
        return false;
    }

    await handler(ctx, message.data || {});
    return true;
}

export type { RouteContext, LocalRouteContext };
