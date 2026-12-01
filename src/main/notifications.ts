// ============================================================
// Notifications — background chats, approvals, crashed servers
// ============================================================
//
// The bridge emits session events (`chat-finished`, `approval-needed`,
// `server-crashed`); this decides whether and how to tell the user:
//   - the user is looking at that chat (window focused, chat selected):
//     nothing — they can see it;
//   - the window is in the background: an OS notification (preference
//     `systemNotifications`); clicking it brings the window back on the
//     chat;
//   - otherwise: an in-app toast, sent to the renderer shell as
//     `app-notification` (toasts with Open / Review / Restart actions).
// `notifyFinished` / `notifyApproval` turn each kind off; crashes always
// show (as a toast, or an OS notification in the background). What the
// server asks to show (`$/showMessage`: config errors, warnings) is always
// a toast.

import type { BrowserWindow } from 'electron';
import { Notification } from 'electron';
import type { PreferencesStore } from './preferences-store';
import type { Session, SessionManager } from './session-manager';

/**
 * `missing`: a chat the user opened no longer exists on the server;
 * `message`: the server's `$/showMessage` (config errors, warnings…).
 */
export type AppNotificationKind = 'finished' | 'approval' | 'crashed' | 'missing' | 'message';

export type MessageLevel = 'error' | 'warning' | 'info';

/** What the renderer shell receives (`app-notification`, `notification-click`). */
export interface AppNotification {
    kind: AppNotificationKind;
    workspaceId: string;
    workspaceName: string;
    chatId?: string;
    chatTitle?: string;
    /** Approvals: what ECA wants to do; crashes: why the server stopped; messages: the text. */
    detail?: string;
    /** Messages: how serious. */
    level?: MessageLevel;
}

export interface SystemNotificationOptions {
    title: string;
    body: string;
    onClick: () => void;
    /** The OS couldn't show it (no notification service…). */
    onFailed?: () => void;
}

interface Deps {
    mainWindow: BrowserWindow;
    preferencesStore: PreferencesStore;
    sessionManager: SessionManager;
    /** Seams for tests. */
    showSystemNotification?: (opts: SystemNotificationOptions) => boolean;
    isFocused?: () => boolean;
}

/** Events the bridge emits on the session manager. */
export interface ChatFinishedEvent { sessionId: string; chatId: string; viewing: boolean }
export interface ApprovalNeededEvent { sessionId: string; chatId: string; viewing: boolean; detail?: string }
export interface ServerCrashedEvent { sessionId: string; error?: string | null }
export interface ChatMissingEvent { sessionId: string; chatId: string; title?: string }
export interface ServerMessageEvent { sessionId: string; level?: string; message: string }

const MAX_TITLE = 80;
const MAX_MESSAGE = 400;
/** The same message from the same workspace isn't repeated within this window (config reloads). */
const MESSAGE_DEDUPE_MS = 30_000;

/** The server's `$/showMessage` type as a level; it sends `warning`, some code paths `warn`. */
export function messageLevel(type: string | undefined): MessageLevel {
    if (type === 'error') return 'error';
    if (type === 'warning' || type === 'warn') return 'warning';
    return 'info';
}

function clip(text: string, max = MAX_TITLE): string {
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// Electron drops notifications that get garbage collected before being
// clicked: keep the live ones referenced. `close` doesn't reliably fire
// everywhere (Linux), so only the latest few are kept.
const liveNotifications = new Set<Notification>();
const MAX_LIVE_NOTIFICATIONS = 20;

function showElectronNotification({ title, body, onClick, onFailed }: SystemNotificationOptions): boolean {
    if (!Notification.isSupported()) return false;
    const n = new Notification({ title, body });
    liveNotifications.add(n);
    for (const old of liveNotifications) {
        if (liveNotifications.size <= MAX_LIVE_NOTIFICATIONS) break;
        liveNotifications.delete(old);
    }
    const release = (): void => { liveNotifications.delete(n); };
    n.on('click', () => {
        release();
        onClick();
    });
    n.on('close', release);
    n.on('failed', () => {
        release();
        onFailed?.();
    });
    n.show();
    return true;
}

export class NotificationCenter {
    constructor(private readonly deps: Deps) {
        const sm = deps.sessionManager;
        sm.on('chat-finished', (e: ChatFinishedEvent) => this.onChatFinished(e));
        sm.on('approval-needed', (e: ApprovalNeededEvent) => this.onApprovalNeeded(e));
        sm.on('server-crashed', (e: ServerCrashedEvent) => this.onServerCrashed(e));
        sm.on('chat-missing', (e: ChatMissingEvent) => this.onChatMissing(e));
        sm.on('server-message', (e: ServerMessageEvent) => this.onServerMessage(e));
    }

    /** When each message was last shown, by workspace + text. */
    private readonly recentMessages = new Map<string, number>();

    private session(id: string): Session | undefined {
        return this.deps.sessionManager.getSession(id);
    }

    private base(session: Session, chatId?: string): Omit<AppNotification, 'kind'> {
        const title = chatId ? session.chatState.getEntry(chatId)?.title : undefined;
        return {
            workspaceId: session.id,
            workspaceName: session.workspaceFolder.name,
            ...(chatId ? { chatId, chatTitle: title?.trim() || 'New chat' } : {}),
        };
    }

    private onChatFinished(e: ChatFinishedEvent): void {
        const session = this.session(e.sessionId);
        if (!session || this.deps.preferencesStore.get().notifyFinished === false) return;
        this.deliver({ kind: 'finished', ...this.base(session, e.chatId) }, e.viewing);
    }

    private onApprovalNeeded(e: ApprovalNeededEvent): void {
        const session = this.session(e.sessionId);
        if (!session || this.deps.preferencesStore.get().notifyApproval === false) return;
        this.deliver({
            kind: 'approval',
            ...this.base(session, e.chatId),
            ...(e.detail ? { detail: clip(e.detail, 120) } : {}),
        }, e.viewing);
    }

    private onServerCrashed(e: ServerCrashedEvent): void {
        const session = this.session(e.sessionId);
        if (!session) return;
        this.deliver({
            kind: 'crashed',
            ...this.base(session),
            ...(e.error ? { detail: clip(e.error.split('\n')[0], 160) } : {}),
        }, false);
    }

    /** Follows the user opening the chat: always an in-app toast. */
    private onChatMissing(e: ChatMissingEvent): void {
        const session = this.session(e.sessionId);
        if (!session) return;
        this.send('app-notification', {
            kind: 'missing',
            workspaceId: session.id,
            workspaceName: session.workspaceFolder.name,
            chatId: e.chatId,
            chatTitle: clip(e.title?.trim() || 'This chat'),
        } satisfies AppNotification);
    }

    /**
     * The server wants the user to read something (a config that doesn't
     * parse, an unknown key, a module that failed…): an in-app toast, so
     * it's there when the user looks, even if it came in the background.
     */
    private onServerMessage(e: ServerMessageEvent): void {
        const session = this.session(e.sessionId);
        const message = e.message?.trim();
        if (!session || !message) return;
        const key = `${session.id}\n${message}`;
        const now = Date.now();
        const last = this.recentMessages.get(key);
        if (last !== undefined && now - last < MESSAGE_DEDUPE_MS) return;
        this.recentMessages.set(key, now);
        for (const [k, at] of this.recentMessages) {
            if (now - at >= MESSAGE_DEDUPE_MS) this.recentMessages.delete(k);
        }
        this.send('app-notification', {
            kind: 'message',
            workspaceId: session.id,
            workspaceName: session.workspaceFolder.name,
            level: messageLevel(e.level),
            detail: clip(message, MAX_MESSAGE),
        } satisfies AppNotification);
    }

    private isFocused(): boolean {
        const w = this.deps.mainWindow;
        if (this.deps.isFocused) return this.deps.isFocused();
        return !w.isDestroyed() && w.isFocused() && w.isVisible() && !w.isMinimized();
    }

    private send(channel: string, data: unknown): void {
        const w = this.deps.mainWindow;
        if (w.isDestroyed()) return;
        // At startup the server can speak (a config error, a crash) before
        // the page that shows toasts has loaded: a message sent then would
        // be lost, so it waits for the page (the shell listens as soon as
        // its script runs, before `did-finish-load`).
        if (w.webContents.isLoading?.()) {
            w.webContents.once('did-finish-load', () => {
                if (!w.isDestroyed()) w.webContents.send(channel, data);
            });
            return;
        }
        w.webContents.send(channel, data);
    }

    /** Toast, OS notification, or nothing when the user is already looking. */
    deliver(n: AppNotification, viewing: boolean): void {
        const focused = this.isFocused();
        if (focused && viewing) return;
        if (!focused && this.deps.preferencesStore.get().systemNotifications !== false) {
            const { title, body } = systemText(n);
            const show = this.deps.showSystemNotification ?? showElectronNotification;
            const shown = show({
                title,
                body,
                onClick: () => {
                    const w = this.deps.mainWindow;
                    if (w.isDestroyed()) return;
                    if (w.isMinimized()) w.restore();
                    w.show();
                    w.focus();
                    this.send('notification-click', n);
                },
                // Then the user finds a toast when they come back.
                onFailed: () => this.send('app-notification', n),
            });
            if (shown) return;
        }
        this.send('app-notification', n);
    }
}

/** Title and body of the OS notification for an event. */
export function systemText(n: AppNotification): { title: string; body: string } {
    switch (n.kind) {
        case 'finished':
            return { title: clip(n.chatTitle ?? 'Chat finished'), body: `Done in ${n.workspaceName}.` };
        case 'approval':
            return {
                title: 'ECA needs your approval',
                body: `${clip(n.chatTitle ?? 'A chat', 60)} · ${n.workspaceName}${n.detail ? ` — ${n.detail}` : ''}`,
            };
        case 'crashed':
            return {
                title: `${n.workspaceName}: the ECA server stopped`,
                body: n.detail ?? 'It exited unexpectedly. Open ECA to restart it.',
            };
        case 'missing':
            return {
                title: 'Chat not found',
                body: `${n.chatTitle ?? 'This chat'} no longer exists in ${n.workspaceName}.`,
            };
        case 'message':
            return { title: `ECA · ${n.workspaceName}`, body: n.detail ?? '' };
    }
}
