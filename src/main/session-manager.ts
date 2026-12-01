// ============================================================
// Session manager — orchestrates multiple ECA sessions
// ============================================================
//
// A session is the runtime side of a sidebar workspace: its folder, its
// ECA server (running only while the workspace is awake) and its chat
// state. Sessions exist for every sidebar workspace, sleeping ones
// included; lifecycle (wake / sleep / restore) lives in workspaces.ts.

import crypto from 'crypto';
import { EventEmitter } from 'events';
import { EcaServer, EcaServerStatus } from './server';
import { ChatState } from './chat-state';
import { getLogStore } from './log-store';
import type { PreferencesStore } from './preferences-store';
import { sameWorkspaceUri, workspaceDisplayPath } from './session-store';
import type {
    WorkspaceFolder, ChatEntry, SessionInfo, SessionListUpdate,
    WorkspaceInfo, WorkspaceListUpdate, WorkspaceStatus,
} from './protocol';

export interface Session {
    id: string;
    workspaceFolder: WorkspaceFolder;
    ecaServer: EcaServer;
    chatState: ChatState;
    /** Epoch millis of the last user activity (drives auto-sleep and "recent" sorting). */
    lastActive: number;
    /** Whether the workspace's chat list is expanded in the sidebar. */
    expanded: boolean;
}

/** How a server status reads in the sidebar. */
export function workspaceStatusOf(status: EcaServerStatus | string): WorkspaceStatus {
    switch (status) {
        case EcaServerStatus.Running:
            return 'running';
        case EcaServerStatus.Starting:
        case EcaServerStatus.Initializing:
            return 'starting';
        case EcaServerStatus.Failed:
            return 'failed';
        default:
            return 'sleeping';
    }
}

/** True while the session's server is up or on its way up. */
export function isAwake(session: Session): boolean {
    const s = session.ecaServer.status;
    return s === EcaServerStatus.Running
        || s === EcaServerStatus.Starting
        || s === EcaServerStatus.Initializing;
}

export class SessionManager extends EventEmitter {
    private sessions = new Map<string, Session>();
    private _activeSessionId: string | null = null;

    constructor(private preferencesStore?: PreferencesStore) {
        super();
    }

    get activeSessionId(): string | null {
        return this._activeSessionId;
    }

    set activeSessionId(id: string | null) {
        this._activeSessionId = id;
    }

    getActiveSession(): Session | undefined {
        if (!this._activeSessionId) return undefined;
        return this.sessions.get(this._activeSessionId);
    }

    createSession(
        workspaceFolder: WorkspaceFolder,
        opts: { lastActive?: number; expanded?: boolean } = {},
    ): Session {
        const id = crypto.randomUUID();
        const ecaServer = new EcaServer(this.preferencesStore);

        // Route every `onLog` line (stderr chunks + lifecycle messages
        // emitted by EcaServer itself) into the central LogStore so the
        // Logs UI and the on-disk `eca-server.log` both receive them.
        const logStore = getLogStore();
        ecaServer.onLog = (msg: string) => {
            logStore.append({ sessionId: id, source: 'server', text: msg });
        };

        const chatState = new ChatState([workspaceFolder], id);

        const session: Session = {
            id,
            workspaceFolder,
            ecaServer,
            chatState,
            lastActive: opts.lastActive ?? Date.now(),
            expanded: opts.expanded ?? true,
        };
        this.sessions.set(id, session);
        this.emit('session-created', session);
        return session;
    }

    async removeSession(id: string): Promise<void> {
        const session = this.sessions.get(id);
        if (!session) return;

        try {
            await session.ecaServer.stop();
        } catch (err) {
            console.error('[SessionManager] Error stopping server for session', id, err);
            // Swallow: we still want to remove the session from the map
            // even if server shutdown fails, so we don't leak state.
        }

        this.sessions.delete(id);
        this.emit('session-removed', id);

        if (this._activeSessionId === id) {
            const remaining = Array.from(this.sessions.keys());
            this._activeSessionId = remaining.length > 0 ? remaining[0] : null;
        }
    }

    getSession(id: string): Session | undefined {
        return this.sessions.get(id);
    }

    getAllSessions(): Session[] {
        return Array.from(this.sessions.values());
    }

    findSessionByUri(uri: string): Session | undefined {
        for (const session of this.sessions.values()) {
            if (sameWorkspaceUri(session.workspaceFolder.uri, uri)) return session;
        }
        return undefined;
    }

    /** Move a session to `toIndex` in the sidebar order (clamped). */
    moveSession(id: string, toIndex: number): void {
        const ordered = Array.from(this.sessions.values());
        const from = ordered.findIndex((s) => s.id === id);
        if (from === -1) return;
        const [moved] = ordered.splice(from, 1);
        const to = Math.max(0, Math.min(ordered.length, Math.floor(toIndex)));
        ordered.splice(to, 0, moved);
        this.sessions = new Map(ordered.map((s) => [s.id, s]));
    }

    getSessionForChat(chatId: string): Session | undefined {
        for (const session of this.sessions.values()) {
            // Side questions aren't in the sidebar, but are the workspace's.
            if (session.chatState.hasEntry(chatId) || session.chatState.isAside(chatId)) {
                return session;
            }
        }
        return undefined;
    }

    getAggregatedChatList(): { entries: ChatEntry[]; activeSessionId: string | null } {
        const allEntries: ChatEntry[] = [];
        for (const session of this.sessions.values()) {
            const { entries } = session.chatState.getChatListUpdate();
            allEntries.push(...entries);
        }
        return { entries: allEntries, activeSessionId: this._activeSessionId };
    }

    getSessionInfoList(): SessionListUpdate {
        const sessions: SessionInfo[] = Array.from(this.sessions.values()).map((session) => ({
            id: session.id,
            workspaceFolder: session.workspaceFolder,
            status: session.ecaServer.status,
        }));
        return { sessions, activeSessionId: this._activeSessionId };
    }

    /** Sidebar snapshot of every workspace, in sidebar order. */
    getWorkspaceInfoList(): WorkspaceListUpdate {
        const workspaces: WorkspaceInfo[] = Array.from(this.sessions.values()).map((session) => {
            const server = session.ecaServer;
            const status = workspaceStatusOf(server.status);
            const lastError = server.lastError;
            return {
                id: session.id,
                uri: session.workspaceFolder.uri,
                name: session.workspaceFolder.name,
                path: workspaceDisplayPath(session.workspaceFolder.uri),
                status,
                serverStatus: server.status,
                expanded: session.expanded,
                lastActive: session.lastActive,
                progress: status === 'starting' ? server.getStartupProgress() : null,
                error: status === 'failed'
                    ? {
                        title: lastError?.startsWith('ECA server stopped unexpectedly')
                            ? 'ECA server crashed'
                            : 'ECA server failed to start',
                        detail: lastError ?? 'The ECA server stopped. Check the logs for details.',
                    }
                    : null,
                ...(server.serverVersion ? { serverVersion: server.serverVersion } : {}),
            };
        });
        return { workspaces, activeWorkspaceId: this._activeSessionId };
    }
}
