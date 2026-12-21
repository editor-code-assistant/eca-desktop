// ============================================================
// Protocol types — IPC message payloads & JSON-RPC params
// ============================================================

// ── Shared ──

export interface WorkspaceFolder {
    name: string;
    uri: string;
}

export interface ChatEntry {
    id: string;
    title: string;
    status: string;
    workspaceFolderName: string;
    /**
     * Epoch millis the chat was last touched. Populated from the server on
     * `chat/list` and refreshed locally on `chat/opened` or when an entry is
     * first created in the current session. Optional because very old call
     * sites may still omit it.
     */
    updatedAt?: number;
    /** Id of the workspace (session) the chat belongs to. */
    workspaceId?: string;
    /** Finished while the user was looking at something else. */
    unread?: boolean;
    /** Desktop-only sidebar organisation (see chat-meta-store.ts). */
    pinned?: boolean;
    archived?: boolean;
    /** From `chat/list`, when known. */
    messageCount?: number;
    model?: string;
}

export interface ChatListUpdate {
    entries: ChatEntry[];
    selectedId: string | null;
    activeWorkspaceFolderName: string | null;
    activeWorkspaceId?: string | null;
}

// ── Workspaces (sidebar) ──

/**
 * A sidebar workspace's state as the UI shows it:
 * - `sleeping`: no ECA server running; chats listed from the cache, opening one wakes it;
 * - `starting`: server downloading / spawning / initializing (see `progress`);
 * - `running`: ready;
 * - `failed`: the server couldn't start or crashed (see `error`).
 */
export type WorkspaceStatus = 'sleeping' | 'starting' | 'running' | 'failed';

export interface WorkspaceProgress {
    label: string;
    /** 1-based step currently running, out of `total`. */
    n: number;
    total: number;
    /** Startup stage: update-check | download | verify | install | spawn | init. */
    phase?: string;
    /** While the server binary downloads: bytes received / expected (total 0 = unknown). */
    download?: { received: number; total: number };
}

export interface WorkspaceError {
    title: string;
    detail: string;
}

export interface WorkspaceInfo {
    /** Runtime id (the session id), stable while the app runs. */
    id: string;
    uri: string;
    name: string;
    /** Human-friendly path (`~/dev/eca`). */
    path: string;
    status: WorkspaceStatus;
    /** Raw `EcaServerStatus` behind `status`. */
    serverStatus: string;
    expanded: boolean;
    lastActive?: number;
    progress?: WorkspaceProgress | null;
    error?: WorkspaceError | null;
    serverVersion?: string;
}

export interface WorkspaceListUpdate {
    workspaces: WorkspaceInfo[];
    activeWorkspaceId: string | null;
}

// ── JSON-RPC Initialize ──

export interface InitializeParams {
    /** The app's PID, which the server watches to exit with it. Omitted
     *  when the `sendProcessId` preference is off (sandboxed servers). */
    processId?: number;
    clientInfo: { name: string; version: string };
    capabilities: {
        codeAssistant: {
            chat: boolean;
            chatCapabilities?: {
                askQuestion?: boolean;
                /** History changes applied in place (`chat/truncated`, flags with `afterContentId`), chats paged. */
                incrementalUpdates?: { historyPageSize?: number };
            };
        };
    };
    workspaceFolders: WorkspaceFolder[];
    /** Extra ECA config, below the user's config files in priority. */
    initializationOptions?: Record<string, unknown>;
}

export interface InitializeResult {
    [key: string]: unknown;
}

// ── Chat RPC Params ──

export interface ChatPromptParams {
    chatId?: string;
    message: string;
    model?: string;
    agent?: string;
    variant?: string;
    trust?: string;
    requestId?: string;
    contexts?: unknown[];
}

export interface ChatPromptResult {
    chatId: string;
    model?: string;
    /**
     * What the server does next: `prompting` (a reply streams), `login`,
     * `error` — and `idle` for prompts handled on the spot (`/costs`, …).
     */
    status?: string;
}

export interface ChatDeleteParams {
    chatId: string;
}

export interface ChatIdParams {
    chatId: string;
}

export interface ChatRollbackParams {
    chatId: string;
    [key: string]: unknown;
}

/** `$/showMessage`: something the server wants the user to read (config errors, warnings…). */
export interface ShowMessageParams {
    type: string;
    message: string;
}

/** `chat/clear`: `messages` drops the history, its tool calls and remembered approvals. */
export interface ChatClearParams {
    chatId: string;
    messages?: boolean;
}

export interface ChatFlagParams {
    chatId: string;
    [key: string]: unknown;
}

export interface ChatForkParams {
    chatId: string;
    [key: string]: unknown;
}

/** `chat/fork` answer: the new chat (absent when `contentId` matched nothing). */
export interface ChatForkResponse {
    chatId?: string;
    /** The rest of its history, when only its newest messages were streamed. */
    meta?: ChatHistoryMeta;
}

/**
 * Where the loaded part of a chat's history sits in the whole: older
 * messages are paged with `chat/history` `before: beforeCursor` (null at
 * the start of the chat).
 */
export interface ChatHistoryMeta {
    total: number;
    returned: number;
    beforeCursor: string | null;
    afterCursor: string | null;
    compactionCursor: string | null;
}

/** `chat/history`: a page of a chat's history, answered at once (no streaming). */
export interface ChatHistoryParams {
    chatId: string;
    limit?: number;
    before?: string;
    after?: string;
}

export interface ChatHistoryResponse {
    contents?: ChatContentReceivedParams[];
    meta?: ChatHistoryMeta;
    error?: { code: string; message?: string };
}

/**
 * `chat/truncated` (incrementalUpdates): drop a message and all after it
 * (`contentId`), or all after a message kept (`afterContentId`, like the
 * flag a chat was rolled back to).
 */
export interface ChatTruncatedParams {
    chatId: string;
    contentId?: string;
    afterContentId?: string;
}

/**
 * `chat/inlinePrompt`: a prompt in a client-minted chat; with `sourceChatId`
 * a new one starts as a fork of that chat's history (not replayed).
 */
export interface ChatInlinePromptParams {
    chatId: string;
    sourceChatId?: string;
    message: string;
    [key: string]: unknown;
}

export interface ChatUpdateParams {
    chatId: string;
    [key: string]: unknown;
}

export interface ChatListParams {
    /** Optional upper bound on the number of chats returned. */
    limit?: number;
    /** Sort key; server default is "updatedAt" when omitted. */
    sortBy?: 'updatedAt' | 'createdAt';
}

export interface ChatSummary {
    id: string;
    title?: string;
    status: string;
    createdAt?: number;
    updatedAt?: number;
    model?: string;
    messageCount: number;
    /** `inline` for chats made by `chat/inlinePrompt` (side questions, editors' inline prompts). */
    kind?: 'inline';
}

export interface ChatListResponse {
    chats: ChatSummary[];
}

export interface ChatOpenParams {
    chatId: string;
    /** Replay only this many of the newest messages (then `meta` tells the rest). */
    limit?: number;
    before?: string;
    after?: string;
}

export interface ChatOpenResponse {
    /** True when the chat was replayed (chat/cleared + chat/opened + content). */
    found: boolean;
    chatId?: string;
    title?: string;
    /** With `limit`: where the replayed messages sit in the whole history. */
    meta?: ChatHistoryMeta;
    error?: { code: string; message?: string };
}

export interface QueryContextParams {
    requestId?: string;
    [key: string]: unknown;
}

export interface QueryContextResult {
    contexts: unknown[];
    requestId?: string;
}

export interface QueryCommandsParams {
    requestId?: string;
    [key: string]: unknown;
}

export interface QueryCommandsResult {
    commands: unknown[];
    requestId?: string;
}

export interface QueryFilesParams {
    requestId?: string;
    [key: string]: unknown;
}

export interface QueryFilesResult {
    files: unknown[];
    requestId?: string;
}

// ── Chat Notifications ──

export interface ChatContentReceivedParams {
    chatId: string;
    parentChatId?: string;
    [key: string]: unknown;
}

export interface ChatClearedParams {
    chatId: string;
    messages?: unknown;
    [key: string]: unknown;
}

export interface ChatDeletedParams {
    chatId: string;
}

export interface ChatOpenedParams {
    chatId: string;
    title?: string;
    status?: string;
    parentChatId?: string;
    /** A chat the server made (fork, side question): only its newest messages follow. */
    history?: ChatHistoryMeta;
    [key: string]: unknown;
}

export interface ChatStatusChangedParams {
    chatId: string;
    status: string;
    [key: string]: unknown;
}

export interface ChatToolCallParams {
    chatId: string;
    [key: string]: unknown;
}

export interface ChatPromptStopParams {
    chatId: string;
}

export interface ChatSteerParams {
    chatId: string;
    [key: string]: unknown;
}

export interface ChatModelChangedParams {
    chatId: string;
    [key: string]: unknown;
}

export interface ChatAgentChangedParams {
    chatId: string;
    [key: string]: unknown;
}

// ── Chat Ask Question (server → client request) ──

export interface AskQuestionOption {
    label: string;
    description?: string;
}

export interface AskQuestionParams {
    chatId: string;
    question: string;
    options: AskQuestionOption[];
    toolCallId?: string;
    allowFreeform?: boolean;
}

export interface AskQuestionResult {
    answer: string | null;
    cancelled: boolean;
}

// ── MCP ──

export interface McpServerNameParams {
    name: string;
}

export interface McpUpdateServerParams {
    name: string;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    url?: string;
    headers?: Record<string, string>;
    requestId?: string;
}

export interface McpUpdateServerResult {
    requestId?: string;
    [key: string]: unknown;
}

/**
 * Payload for `mcp/addServer` (JSON-RPC request).
 *
 * Exactly one of stdio (`command` + optional `args`/`env`) or HTTP
 * (`url` + optional `headers`) must be supplied. `scope` defaults to
 * "global" on the server; "workspace" requires `workspaceUri`.
 */
export interface McpAddServerParams {
    name: string;
    // stdio transport
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    // HTTP transport
    url?: string;
    headers?: Record<string, string>;
    clientId?: string;
    clientSecret?: string;
    oauthPort?: number;
    // shared
    disabled?: boolean;
    scope?: 'global' | 'workspace';
    workspaceUri?: string;
    requestId?: string;
}

export interface McpAddServerResult {
    requestId?: string;
    server?: ToolServerUpdatedParams;
    error?: { code: string; message: string; data?: unknown };
    [key: string]: unknown;
}

export interface McpRemoveServerParams {
    name: string;
    requestId?: string;
}

export interface McpRemoveServerResult {
    requestId?: string;
    name?: string;
    removed?: boolean;
    error?: { code: string; message: string; data?: unknown };
    [key: string]: unknown;
}

// ── Tool Servers ──

export interface ToolServerUpdatedParams {
    name: string;
    [key: string]: unknown;
}

export interface ToolServerRemovedParams {
    name: string;
}

// ── Config ──

export interface ConfigUpdatedParams {
    [key: string]: unknown;
}

// ── Providers ──

export interface ProvidersRequestParams {
    requestId?: string;
    [key: string]: unknown;
}

export interface ProvidersResult {
    requestId?: string;
    [key: string]: unknown;
}

// ── Audio (voice dictation) ──

/** `audio/transcribe`: a recording the webview made, to put in the prompt. */
export interface AudioTranscribeParams {
    requestId?: string;
    chatId?: string;
    /** The chat's model, whose provider transcribes. */
    model?: string;
    /** The recording, base64-encoded. */
    audio: string;
    mimeType: string;
    language?: string;
}

export interface AudioTranscribeResult {
    text: string;
    provider: string;
    model?: string;
}

// ── $/progress (server → client) ──
//
// Notification emitted by the ECA server while background initialization
// tasks run (e.g. loading models, warming indexers). Mirrors what
// eca-emacs consumes via (eca--handle-progress): the client keeps a map
// of taskId → { title, type } and can derive a "N/M · title" progress
// line to show while any task is still in the 'start' state.
//
// `type` transitions monotonically from 'start' to 'finish' for a given
// taskId; the title for a taskId is stable across both events.
export interface ProgressParams {
    taskId: string;
    title: string;
    type: 'start' | 'finish';
}

// ── Background Jobs ──

export interface JobsListParams {
    requestId?: string;
}

export interface JobsReadOutputParams {
    jobId: string;
    requestId?: string;
}

export interface JobsKillParams {
    jobId: string;
    requestId?: string;
}

export interface JobsResult {
    requestId?: string;
    [key: string]: unknown;
}

// ── Editor Actions (desktop-only, not RPC) ──

export interface EditorOpenFileData {
    path: string;
    /** Line to open it at (editors that take one; 1-based). */
    line?: number;
}

export interface EditorOpenUrlData {
    url: string;
}

export interface EditorSaveFileData {
    defaultName?: string;
    content: string;
}

export interface EditorReadInputData {
    /** Prompt title (ProvidersTab login flows). */
    title?: string;
    /** Prompt message (ChatPrompt command-argument flow). */
    message?: string;
    placeholder?: string;
    /** When present, the dialog renders a pick list of these labels. */
    options?: string[];
    /** Mask the typed value (secrets / API keys). */
    password?: boolean;
    /**
     * Present when the caller used webviewSendAndGet (ChatPrompt): the
     * response is sent back as `editor/readInput` with this id. Absent
     * for ProvidersTab, which listens for `editor/readInputResponse`.
     */
    requestId?: string;
}

export interface EditorSaveClipboardImageData {
    base64Data: string;
    mimeType: string;
    requestId: string;
}

/** `editor/saveImage`: save an image of the chat to a file the user picks. */
export interface EditorSaveImageData {
    /** The image bytes, base64-encoded (no `data:` prefix). */
    base64: string;
    mediaType: string;
    /** The file name to suggest, e.g. `eca-image-20250101-120000.png`. */
    defaultName?: string;
}

/** Where the pasted image was saved — or why it wasn't (the chat says so). */
export interface EditorSaveClipboardImageResult {
    requestId: string;
    path?: string;
    error?: 'too-large' | 'failed';
    /** Bytes, with `too-large`, and the most accepted. */
    size?: number;
    max?: number;
}

// ── Editor: ECA global config ──

export interface EditorReadGlobalConfigParams {
    requestId?: string;
}

export interface EditorReadGlobalConfigResult {
    requestId?: string;
    /** Raw file contents. Empty string when the file does not yet exist. */
    contents: string;
    /** Absolute path resolved on the main side (see getGlobalConfigPath). */
    path: string;
    /** Whether the file exists on disk at read time. */
    exists: boolean;
    /** Populated when reading succeeded structurally but an error was caught. */
    error?: string;
}

export interface EditorWriteGlobalConfigData {
    contents: string;
    requestId?: string;
}

export interface EditorWriteGlobalConfigResult {
    requestId?: string;
    ok: boolean;
    /** Absolute path written to when ok === true. */
    path?: string;
    /** Populated on validation or IO failure. Contents are untouched on disk. */
    error?: string;
}

// ── Session Management ──

export interface SessionInfo {
    id: string;
    workspaceFolder: WorkspaceFolder;
    status: string;
}

export interface SessionListUpdate {
    sessions: SessionInfo[];
    activeSessionId: string | null;
}

export interface RecentWorkspace {
    uri: string;
    name: string;
    lastOpened: number;
    /**
     * Human-friendly path computed main-side when sending welcome-data
     * (native separators, decoded, `~`-shortened on POSIX). Not persisted.
     */
    displayPath?: string;
    /** Chats remembered for this folder (from the chat cache). Not persisted. */
    chatCount?: number;
    /** Whether the folder is currently a sidebar workspace. Not persisted. */
    inSidebar?: boolean;
}

export interface WelcomeData {
    recentWorkspaces: RecentWorkspace[];
}

// ── IPC Message (renderer -> main) ──

export type IpcMessageType =
    | 'webview/ready'
    | 'server/setTrust'
    | 'chat/userPrompt'
    | 'chat/queryContext'
    | 'chat/queryCommands'
    | 'chat/queryFiles'
    | 'chat/delete'
    | 'chat/clearChat'
    | 'chat/rollback'
    | 'chat/addFlag'
    | 'chat/removeFlag'
    | 'chat/fork'
    | 'chat/inlinePrompt'
    | 'chat/update'
    | 'chat/list'
    | 'chat/open'
    | 'chat/history'
    | 'chat/toolCallApprove'
    | 'chat/toolCallReject'
    | 'chat/promptStop'
    | 'chat/promptSteer'
    | 'chat/promptSteerRemove'
    | 'chat/selectedModelChanged'
    | 'chat/selectedAgentChanged'
    | 'chat/answerQuestion'
    | 'mcp/startServer'
    | 'mcp/stopServer'
    | 'mcp/connectServer'
    | 'mcp/logoutServer'
    | 'mcp/disableServer'
    | 'mcp/enableServer'
    | 'mcp/updateServer'
    | 'mcp/addServer'
    | 'mcp/removeServer'
    | 'providers/list'
    | 'providers/login'
    | 'providers/loginInput'
    | 'providers/logout'
    | 'audio/transcribe'
    | 'jobs/list'
    | 'jobs/readOutput'
    | 'jobs/kill'
    | 'editor/openFile'
    | 'editor/statPaths'
    | 'editor/readFile'
    | 'editor/revealFile'
    | 'editor/openUrl'
    | 'editor/readInput'
    | 'editor/saveFile'
    | 'editor/saveClipboardImage'
    | 'editor/pickPaths'
    | 'editor/saveImage'
    | 'editor/toggleSidebar'
    | 'editor/openGlobalConfig'
    | 'editor/readGlobalConfig'
    | 'editor/writeGlobalConfig'
    | 'logs/snapshot'
    | 'logs/clear'
    | 'logs/openFolder';

export interface IpcMessage {
    type: IpcMessageType;
    data: Record<string, unknown>;
}
