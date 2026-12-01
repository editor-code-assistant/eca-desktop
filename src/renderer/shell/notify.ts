// ============================================================
// Shell — notification toasts
// ============================================================
//
// main/notifications.ts decides when the user should hear about a chat
// that finished in the background, a tool call waiting for approval or a
// crashed server: an OS notification while the window is in the
// background (clicking it lands here as `notification-click`), else an
// `app-notification` that becomes a toast with the obvious next step.

import { api } from './api';
import type { AppNotification } from './api';
import { openChat, openLogs } from './sidebar';
import { chatById } from './state';
import { dismissToast, toast } from './ui';

/** Toasts on screen, per chat / workspace, so a newer one replaces an older one. */
const shown = new Map<string, { id: number; chatId?: string }>();

function keyOf(n: AppNotification): string {
    // Server messages stack by text: two config warnings both stay.
    if (n.kind === 'message') return `message:${n.workspaceId}:${n.detail ?? ''}`;
    return `${n.kind}:${n.chatId ?? n.workspaceId}`;
}

const MESSAGE_TITLE: Record<NonNullable<AppNotification['level']>, string> = {
    error: 'ECA error',
    warning: 'ECA warning',
    info: 'ECA',
};

function open(n: AppNotification): void {
    if (n.chatId && chatById(n.chatId)) openChat(n.chatId);
    else api?.activateWorkspace(n.workspaceId);
}

function show(n: AppNotification): void {
    const key = keyOf(n);
    const previous = shown.get(key);
    if (previous) dismissToast(previous.id);
    const chat = n.chatTitle ?? 'A chat';
    let id = 0;
    // Gone (expired, closed or acted on): stop tracking it.
    const forget = (): void => {
        if (shown.get(key)?.id === id) shown.delete(key);
    };
    const acting = (act: () => void) => (): void => {
        forget();
        act();
    };
    switch (n.kind) {
        case 'finished':
            id = toast({
                kind: 'ok', icon: 'check', title: `${chat} is done`, text: `In ${n.workspaceName}.`,
                actions: [{ label: 'Open', act: acting(() => open(n)) }],
                timeout: 6000,
                onExpire: forget,
            });
            break;
        case 'approval':
            id = toast({
                kind: 'approval', icon: 'shieldAlert', title: 'Approval needed',
                text: `${chat} · ${n.workspaceName}${n.detail ? ` — ${n.detail}` : ''}`,
                actions: [{ label: 'Review', act: acting(() => open(n)) }],
                timeout: 12000,
                onExpire: forget,
            });
            break;
        case 'crashed':
            id = toast({
                kind: 'danger', icon: 'alertCircle', title: `${n.workspaceName}: the ECA server stopped`,
                text: n.detail ?? 'It exited unexpectedly.',
                actions: [
                    { label: 'Restart', act: acting(() => api?.restartWorkspace(n.workspaceId)) },
                    { label: 'View logs', act: acting(openLogs) },
                ],
                timeout: 12000,
                onExpire: forget,
            });
            break;
        case 'message': {
            const level = n.level ?? 'info';
            id = toast({
                kind: level === 'error' ? 'danger' : level === 'warning' ? 'approval' : '',
                icon: level === 'info' ? 'info' : level === 'warning' ? 'alert' : 'alertCircle',
                title: `${MESSAGE_TITLE[level]} · ${n.workspaceName}`,
                text: n.detail ?? '',
                actions: [{ label: 'View logs', act: acting(openLogs) }],
                timeout: level === 'error' ? 20000 : 10000,
                onExpire: forget,
            });
            break;
        }
        case 'missing':
            // Not tracked: nothing can make it moot later.
            toast({
                kind: 'danger', icon: 'alertCircle', title: 'Chat not found',
                text: `${chat} no longer exists in ${n.workspaceName} — it was probably deleted from another ECA client.`,
                timeout: 8000,
            });
            return;
        default:
            return;
    }
    shown.set(key, { id, ...(n.chatId ? { chatId: n.chatId } : {}) });
}

/** The user opened a chat: its toasts are moot. */
export function chatViewed(chatId: string | null): void {
    if (!chatId) return;
    for (const [key, t] of shown) {
        if (t.chatId === chatId) {
            dismissToast(t.id);
            shown.delete(key);
        }
    }
}

export function installNotifications(): void {
    if (!api) return;
    api.onAppNotification((n) => {
        if (n && typeof n.kind === 'string') show(n);
    });
    // An OS notification was clicked: main already brought the window back.
    api.onNotificationClick((n) => {
        if (n && typeof n.workspaceId === 'string') open(n);
    });
}
