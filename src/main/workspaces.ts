// ============================================================
// Workspaces — sidebar workspaces' lifecycle and persistence
// ============================================================
//
// Every folder in the sidebar is a workspace backed by a session. A
// workspace is either awake (its ECA server starting / running) or
// sleeping (no server; chats listed from the cache, opening one wakes
// it). The sidebar is persisted and restored on launch, waking only the
// workspace that was active; idle background workspaces fall asleep
// after a while, and at most N stay awake at once (preferences).

import type { BrowserWindow, IpcMainEvent } from 'electron';
import { clipboard, dialog, ipcMain, shell } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import type { Bridge } from './bridge';
import type { ChatCache } from './chat-cache';
import { PENDING_CHAT_ID } from './chat-state';
import * as editorActions from './editor-actions';
import type { PreferencesStore } from './preferences-store';
import { autoSleepMinutes, maxAwakeWorkspaces } from './preferences-store';
import type { WorkspaceFolder, RecentWorkspace } from './protocol';
import { EcaServerStatus } from './server';
import type { Session, SessionManager } from './session-manager';
import { isAwake } from './session-manager';
import type { PersistedWorkspace, SessionStore } from './session-store';
import { workspaceDisplayPath } from './session-store';

const AUTO_SLEEP_CHECK_MS = 60_000;
const PERSIST_DEBOUNCE_MS = 1_000;

export interface WorkspaceControllerDeps {
    mainWindow: BrowserWindow;
    sessionManager: SessionManager;
    sessionStore: SessionStore;
    preferencesStore: PreferencesStore;
    chatCache: ChatCache;
    bridge: Bridge;
}

/** Why a workspace fell asleep without the user asking (for a toast). */
export type AutoSleepReason = 'idle' | 'limit';

function folderPathOf(uri: string): string {
    try {
        return fileURLToPath(uri);
    } catch {
        return uri;
    }
}

export class WorkspaceController {
    private readonly mainWindow: BrowserWindow;
    private readonly sessionManager: SessionManager;
    private readonly sessionStore: SessionStore;
    private readonly preferencesStore: PreferencesStore;
    private readonly chatCache: ChatCache;
    private readonly bridge: Bridge;
    private autoSleepTimer: NodeJS.Timeout | null = null;
    private persistTimer: NodeJS.Timeout | null = null;
    /** Workspaces asked to wake while being put to sleep. */
    private readonly wakeAfterStop = new Set<string>();

    constructor(deps: WorkspaceControllerDeps) {
        this.mainWindow = deps.mainWindow;
        this.sessionManager = deps.sessionManager;
        this.sessionStore = deps.sessionStore;
        this.preferencesStore = deps.preferencesStore;
        this.chatCache = deps.chatCache;
        this.bridge = deps.bridge;

        // The bridge asks for a wake when the user acts on a sleeping
        // workspace (opens one of its chats, sends a prompt, …).
        this.sessionManager.on('wake-requested', (id: string) => {
            void this.wake(id);
        });
        this.sessionManager.on('activity', () => this.persistSoon());
    }

    // ── Restore ──

    /**
     * Recreate the sidebar from disk. Every workspace comes back asleep
     * with its cached chats; the one that was active is woken on its last
     * chat (or a new chat), per the `startupRestore` preference.
     */
    restore(): void {
        const mode = this.preferencesStore.get().startupRestore ?? 'restore';
        if (mode === 'empty') {
            this.sessionStore.clearWorkspaces();
            return;
        }
        for (const w of this.sessionStore.getWorkspaces()) {
            if (this.sessionManager.findSessionByUri(w.uri)) continue;
            this.createSleepingSession({ name: w.name, uri: w.uri }, w);
        }
        const lastUri = this.sessionStore.getLastActiveUri();
        const active = (lastUri ? this.sessionManager.findSessionByUri(lastUri) : undefined)
            ?? this.sessionManager.getAllSessions()[0];
        if (!active) return;

        const lastChatId = active.chatState.selectedChatId;
        if (mode === 'restore' && lastChatId && !active.chatState.isHidden(lastChatId)) {
            this.bridge.selectChat(active, lastChatId); // wakes it, opens the chat once up
        } else {
            this.bridge.newChatIn(active); // wakes it
        }
    }

    private createSleepingSession(folder: WorkspaceFolder, persisted?: Partial<PersistedWorkspace>): Session {
        const session = this.sessionManager.createSession(folder, {
            lastActive: persisted?.lastActive,
            expanded: persisted?.expanded ?? true,
        });
        this.bridge.attachSession(session);
        session.chatState.addCachedEntries(this.chatCache.get(folder.uri));
        this.bridge.hidePendingDeletes(session);
        const lastChatId = persisted?.lastChatId;
        if (lastChatId && session.chatState.hasEntry(lastChatId)) {
            session.chatState.selectedChatId = lastChatId;
        }
        return session;
    }

    // ── Add / activate ──

    /**
     * Open a folder as a workspace (folder picker when `uri` is omitted)
     * and switch to a new chat in it. A folder already in the sidebar is
     * just activated. `uri` may also be a plain path (drag & drop); a
     * dropped file stands for its folder.
     */
    async add(uri?: string): Promise<Session | undefined> {
        let folderPath: string | undefined;
        if (uri) {
            // fileURLToPath so paths with spaces / unicode decode correctly
            // (`new URL(uri).pathname` keeps percent-encoding).
            const raw = folderPathOf(uri);
            if (!path.isAbsolute(raw)) {
                console.warn('[Workspaces] Ignoring a workspace path that is not absolute:', raw);
                return undefined;
            }
            // Normalized (no trailing separator, no `..`), so the same
            // folder always maps to the same URI.
            folderPath = path.resolve(raw);
            let stat: fs.Stats;
            try {
                stat = fs.statSync(folderPath);
            } catch {
                this.addFailed(folderPath, 'not-found');
                return undefined;
            }
            // A dropped file stands for its folder.
            if (stat.isFile()) folderPath = path.dirname(folderPath);
            else if (!stat.isDirectory()) {
                this.addFailed(folderPath, 'not-a-folder');
                return undefined;
            }
        } else {
            const result = await dialog.showOpenDialog(this.mainWindow, {
                properties: ['openDirectory'],
                title: 'Open a folder as a workspace',
            });
            if (result.canceled || result.filePaths.length === 0) return undefined;
            folderPath = result.filePaths[0];
        }
        if (!folderPath) return undefined;

        const folder: WorkspaceFolder = {
            name: path.basename(folderPath) || folderPath,
            uri: pathToFileURL(folderPath).href,
        };

        const existing = this.sessionManager.findSessionByUri(folder.uri);
        if (existing) {
            existing.expanded = true;
            this.activate(existing.id);
            return existing;
        }

        const session = this.createSleepingSession(folder, { expanded: true, lastActive: Date.now() });
        this.sessionStore.addWorkspace(folder);
        this.sessionStore.addRecent(folder);
        this.bridge.newChatIn(session); // activates + wakes
        this.persistSoon();
        this.sendWelcomeData();
        return session;
    }

    /** Tell the user why a folder couldn't be opened (a toast). */
    private addFailed(folderPath: string, reason: 'not-found' | 'not-a-folder'): void {
        console.warn(`[Workspaces] Can't open ${folderPath} as a workspace: ${reason}`);
        if (this.mainWindow.isDestroyed()) return;
        this.mainWindow.webContents.send('workspace-event', {
            type: 'add-failed',
            path: folderPath,
            reason,
        });
    }

    /** Switch to a workspace: its last selected chat, else a new chat. */
    activate(id: string): void {
        const session = this.sessionManager.getSession(id);
        if (!session) return;
        const selected = session.chatState.selectedChatId;
        if (selected && selected !== PENDING_CHAT_ID && session.chatState.hasEntry(selected)
            && !session.chatState.isHidden(selected)) {
            this.bridge.selectChat(session, selected);
        } else {
            this.bridge.newChatIn(session);
        }
        this.persistSoon();
    }

    // ── Lifecycle ──

    /** Start a sleeping (or failed) workspace's server. */
    async wake(id: string): Promise<void> {
        const session = this.sessionManager.getSession(id);
        if (!session) return;
        if (session.ecaServer.isStopping) {
            // Being put to sleep right now: start again once it's down.
            this.wakeAfterStop.add(id);
            return;
        }
        if (isAwake(session)) return;
        this.wakeAfterStop.delete(id);

        // Waking is activity: without it a woken background workspace
        // (Wake / Retry) would look idle since its last session and fall
        // back asleep on the next auto-sleep tick.
        session.lastActive = Date.now();
        this.persistSoon();
        this.enforceAwakeLimit(session);
        session.ecaServer.resetRestartAttempts();
        try {
            // `start()` flips the status to Starting synchronously, so a
            // second wake request while this one is in flight is a no-op.
            await session.ecaServer.start([session.workspaceFolder]);
            if (session.id === this.sessionManager.activeSessionId && !this.mainWindow.isDestroyed()) {
                this.mainWindow.webContents.send('server-message', {
                    type: 'server/statusChanged',
                    data: session.ecaServer.status,
                });
                this.mainWindow.webContents.send('server-message', {
                    type: 'server/setWorkspaceFolders',
                    data: [session.workspaceFolder],
                });
            }
            // The server has rehydrated its persisted chats once `start()`
            // resolves: merge them into the sidebar (replacing the cache).
            await this.bridge.loadSessionChats(session);
        } catch (err) {
            console.error(`[Workspaces] Failed to start the ECA server for ${session.workspaceFolder.name}:`, err);
        }
        this.bridge.sendSessionListUpdate();
    }

    /**
     * Stop a workspace's server, keeping it (and its chats) in the
     * sidebar. If the user acts on it while it stops (opens a chat, sends
     * a prompt), it starts again right after.
     */
    async sleep(id: string): Promise<void> {
        const session = this.sessionManager.getSession(id);
        if (!session || session.ecaServer.status === EcaServerStatus.Stopped) return;
        this.persistNow();
        // What was still waiting for this server is moot now.
        this.bridge.dropQueuedMessages(id);
        try {
            await session.ecaServer.stop();
        } catch (err) {
            console.error(`[Workspaces] Error stopping ${session.workspaceFolder.name}:`, err);
        }
        this.bridge.sendSessionListUpdate();
        if (this.wakeAfterStop.delete(id) && this.sessionManager.getSession(id)) {
            await this.wake(id);
        }
    }

    /** Stop (if needed) and start again — the "Retry" of a failed workspace. */
    async restart(id: string): Promise<void> {
        const session = this.sessionManager.getSession(id);
        if (!session) return;
        if (session.ecaServer.status !== EcaServerStatus.Stopped) {
            try {
                await session.ecaServer.stop();
            } catch (err) {
                console.error(`[Workspaces] Error stopping ${session.workspaceFolder.name}:`, err);
            }
        }
        this.wakeAfterStop.delete(id);
        await this.wake(id);
    }

    /**
     * Take a workspace out of the sidebar: stop its server and forget it.
     * The folder stays in recents and its chats stay on disk (adding it
     * again brings them back).
     */
    async remove(id: string): Promise<void> {
        const session = this.sessionManager.getSession(id);
        if (!session) return;
        const wasActive = this.sessionManager.activeSessionId === id;
        const uri = session.workspaceFolder.uri;

        // Remember its chats for the recents list ("12 chats").
        const chats = session.chatState.getCacheableChats();
        if (chats.length > 0) this.chatCache.set(uri, chats);

        // Clear its chats from the webview before the session goes away.
        if (!this.mainWindow.isDestroyed()) {
            for (const entry of session.chatState.getChatListUpdate().entries) {
                this.mainWindow.webContents.send('server-message', { type: 'chat/deleted', data: entry.id });
            }
        }
        this.sessionStore.removeWorkspace(uri);
        // `removeSession` awaits the server's graceful stop (with SIGKILL
        // escalation) so the sidebar never shows a half-stopped workspace.
        await this.sessionManager.removeSession(id);
        this.wakeAfterStop.delete(id);

        // The active one went away: show the most recently used workspace,
        // preferring one that's already awake over waking another.
        const remaining = this.sessionManager.getAllSessions()
            .sort((a, b) => b.lastActive - a.lastActive);
        const next = remaining.find((s) => isAwake(s)) ?? remaining[0];
        if (wasActive && next) {
            this.activate(next.id);
        } else if (wasActive && !this.mainWindow.isDestroyed()) {
            this.mainWindow.webContents.send('server-message', { type: 'chat/createNewChat', data: {} });
        }
        this.bridge.sendSessionListUpdate();
        this.bridge.sendChatListUpdate();
        this.persistSoon();
        this.sendWelcomeData();
    }

    setExpanded(id: string, expanded: boolean): void {
        const session = this.sessionManager.getSession(id);
        if (!session || session.expanded === expanded) return;
        session.expanded = expanded;
        this.sessionStore.updateWorkspace(session.workspaceFolder.uri, { expanded });
        this.bridge.sendWorkspaceListUpdate();
    }

    move(id: string, toIndex: number): void {
        const session = this.sessionManager.getSession(id);
        if (!session || !Number.isFinite(toIndex)) return;
        this.sessionManager.moveSession(id, toIndex);
        this.sessionStore.moveWorkspace(session.workspaceFolder.uri, toIndex);
        this.bridge.sendWorkspaceListUpdate();
    }

    reveal(id: string): void {
        const session = this.sessionManager.getSession(id);
        if (!session) return;
        void shell.openPath(folderPathOf(session.workspaceFolder.uri));
    }

    copyPath(id: string): void {
        const session = this.sessionManager.getSession(id);
        if (!session) return;
        clipboard.writeText(folderPathOf(session.workspaceFolder.uri));
    }

    /** Open the workspace's `.eca/config.json` when it has one, else the global config. */
    openConfig(id: string): void {
        const session = this.sessionManager.getSession(id);
        const local = session
            ? path.join(folderPathOf(session.workspaceFolder.uri), '.eca', 'config.json')
            : null;
        if (local && fs.existsSync(local)) {
            void shell.openPath(local);
        } else {
            editorActions.openGlobalConfig();
        }
    }

    // ── Auto-sleep ──

    startAutoSleep(): void {
        if (this.autoSleepTimer) return;
        this.autoSleepTimer = setInterval(() => this.autoSleepTick(), AUTO_SLEEP_CHECK_MS);
        this.autoSleepTimer.unref?.();
    }

    stopAutoSleep(): void {
        if (this.autoSleepTimer) {
            clearInterval(this.autoSleepTimer);
            this.autoSleepTimer = null;
        }
    }

    /**
     * A background workspace may sleep: running, idle, nothing in flight —
     * no chat working or waiting for an approval, no background job (a
     * dev server the agent started would die with the server).
     */
    private canAutoSleep(session: Session): boolean {
        return session.id !== this.sessionManager.activeSessionId
            && session.ecaServer.status === EcaServerStatus.Running
            && !session.ecaServer.isStopping
            && !session.chatState.hasBusyChats()
            && !this.bridge.hasRunningJobs(session.id);
    }

    /** Put background workspaces idle for longer than the preference to sleep. */
    autoSleepTick(now: number = Date.now()): string[] {
        const minutes = autoSleepMinutes(this.preferencesStore.get());
        if (minutes <= 0) return [];
        const slept: string[] = [];
        for (const session of this.sessionManager.getAllSessions()) {
            if (!this.canAutoSleep(session)) continue;
            if (now - session.lastActive < minutes * 60_000) continue;
            slept.push(session.id);
            void this.autoSleep(session, 'idle');
        }
        return slept;
    }

    /**
     * About to wake `waking`: if that exceeds the cap on awake workspaces,
     * put the least recently used idle background ones to sleep.
     */
    enforceAwakeLimit(waking: Session): string[] {
        const max = maxAwakeWorkspaces(this.preferencesStore.get());
        if (max <= 0) return [];
        const awake = this.sessionManager.getAllSessions().filter((s) => s !== waking && isAwake(s));
        let excess = awake.length + 1 - max;
        if (excess <= 0) return [];
        const slept: string[] = [];
        const candidates = awake
            .filter((s) => this.canAutoSleep(s))
            .sort((a, b) => a.lastActive - b.lastActive);
        for (const candidate of candidates) {
            if (excess <= 0) break;
            excess -= 1;
            slept.push(candidate.id);
            void this.autoSleep(candidate, 'limit');
        }
        return slept;
    }

    private async autoSleep(session: Session, reason: AutoSleepReason): Promise<void> {
        await this.sleep(session.id);
        if (!this.mainWindow.isDestroyed()) {
            this.mainWindow.webContents.send('workspace-event', {
                type: 'auto-slept',
                workspaceId: session.id,
                name: session.workspaceFolder.name,
                reason,
            });
        }
    }

    // ── Persistence ──

    private persistSoon(): void {
        if (this.persistTimer) return;
        this.persistTimer = setTimeout(() => {
            this.persistTimer = null;
            this.persistNow();
        }, PERSIST_DEBOUNCE_MS);
        this.persistTimer.unref?.();
    }

    /** Save every workspace's activity / selection and the active one. */
    persistNow(): void {
        if (this.persistTimer) {
            clearTimeout(this.persistTimer);
            this.persistTimer = null;
        }
        const updates = this.sessionManager.getAllSessions().map((s) => {
            const selected = s.chatState.selectedChatId;
            return {
                uri: s.workspaceFolder.uri,
                patch: {
                    lastActive: s.lastActive,
                    expanded: s.expanded,
                    lastChatId: selected && selected !== PENDING_CHAT_ID ? selected : undefined,
                },
            };
        });
        const active = this.sessionManager.getActiveSession();
        this.sessionStore.updateWorkspaces(updates, active ? active.workspaceFolder.uri : undefined);
    }

    // ── Welcome / recents ──

    /** Recent folders with their chat counts and whether they're in the sidebar. */
    getRecents(): RecentWorkspace[] {
        return this.sessionStore.getRecents().map((w) => ({
            ...w,
            // Enriched here (not in the renderer): the sandboxed renderer
            // has no os.homedir()/fileURLToPath.
            displayPath: workspaceDisplayPath(w.uri),
            chatCount: this.chatCache.count(w.uri),
            inSidebar: !!this.sessionManager.findSessionByUri(w.uri),
        }));
    }

    sendWelcomeData(): void {
        if (this.mainWindow.isDestroyed()) return;
        this.mainWindow.webContents.send('welcome-data', { recentWorkspaces: this.getRecents() });
    }

    // ── IPC ──

    registerIpc(): void {
        const trusted = (event: IpcMainEvent): boolean =>
            !this.mainWindow.isDestroyed() && event.sender.id === this.mainWindow.webContents.id;
        const on = <T>(channel: string, handler: (data: T) => void): void => {
            ipcMain.on(channel, (event: IpcMainEvent, data: T) => {
                if (!trusted(event)) {
                    console.warn(`[Workspaces] Rejected ${channel} from untrusted sender:`, event.sender.id);
                    return;
                }
                handler(data);
            });
        };
        const withId = (fn: (id: string) => void) => (data: { id?: unknown } | undefined): void => {
            if (typeof data?.id === 'string') fn(data.id);
        };

        on<{ uri?: string } | undefined>('workspace-add', (data) => { void this.add(data?.uri); });
        on('workspace-activate', withId((id) => this.activate(id)));
        on('workspace-wake', withId((id) => { void this.wake(id); }));
        on('workspace-sleep', withId((id) => { void this.sleep(id); }));
        on('workspace-restart', withId((id) => { void this.restart(id); }));
        on('workspace-remove', withId((id) => { void this.remove(id); }));
        on('workspace-reveal', withId((id) => this.reveal(id)));
        on('workspace-copy-path', withId((id) => this.copyPath(id)));
        on('workspace-open-config', withId((id) => this.openConfig(id)));
        on<{ id?: string; expanded?: boolean }>('workspace-set-expanded', (data) => {
            if (typeof data?.id === 'string') this.setExpanded(data.id, data.expanded !== false);
        });
        on<{ id?: string; toIndex?: number }>('workspace-move', (data) => {
            if (typeof data?.id === 'string' && typeof data.toIndex === 'number') this.move(data.id, data.toIndex);
        });
    }
}
