/**
 * ECA Desktop — renderer shell
 *
 * Everything around the embedded eca-webview: the workspaces & chats
 * sidebar, the empty state, and the shared UI layer (menus, tooltips,
 * toasts, dialogs). State comes from the main process (workspace list,
 * chat list, recents, provider summary, preferences); actions go back
 * through the preload API.
 */

import { initThemeBootstrap } from './theme-bootstrap';
import { api, openWebviewRoute } from './shell/api';
import type { ShellCommand, ShellPreferences, WorkspaceEvent } from './shell/api';
import { detectPlatform, setPlatform } from './shell/dom';
import { installDropZone } from './shell/empty';
import { openFind, toggleFind } from './shell/find';
import './shell/areas';
import { chatViewed, installNotifications } from './shell/notify';
import { isOnboardingOpen, refreshOnboarding, startOnboarding } from './shell/onboarding';
import { openPalette, openShortcuts, paletteHooks, togglePalette } from './shell/palette';
import {
    NARROW_PX, addWorkspace, clearCurrentChat, helpHooks, navigateChats, newChatInCurrent, renameCurrentChat, sidebarHooks,
    toggleSidebar,
} from './shell/sidebar';
import { S, applyChatList, applyProviders, applyWorkspaceList } from './shell/state';
import { closeOverlay, installDelegation, renderNow, soon, toast, topOverlay } from './shell/ui';
import { broadcastState, installWebviewLink, linkHooks } from './shell/webview-link';

// Apply the persisted theme before the first paint.
initThemeBootstrap();

setPlatform(detectPlatform(api?.platform));
installDelegation();
installDropZone();
installWebviewLink();
installNotifications();

// Features reachable from several places (sidebar, webview top bar, menu).
sidebarHooks.openPalette = openPalette;
helpHooks.openShortcuts = openShortcuts;
helpHooks.replayOnboarding = replayOnboarding;
linkHooks.find = toggleFind;
linkHooks.replayOnboarding = replayOnboarding;
paletteHooks.find = openFind;

/** Help › Replay onboarding (menu, sidebar help, Settings › About). */
function replayOnboarding(): void {
    closeDismissableOverlays();
    startOnboarding({ replay: true });
}

let onboardingChecked = false;

/**
 * First launch: walk through the setup — once preferences, the sidebar
 * and the recent folders are known. Anyone who already has a workspace
 * or a recent folder (e.g. upgrading) skips it for good.
 */
function maybeStartOnboarding(): void {
    if (onboardingChecked || !S.loaded.prefs || !S.loaded.recents || !S.loaded.workspaces) return;
    onboardingChecked = true;
    if (S.prefs.onboardingCompleted) return;
    if (S.workspaces.length > 0 || S.recents.length > 0) {
        void api?.setPreferences({ onboardingCompleted: true });
        return;
    }
    startOnboarding();
}

/** F2: rename in the sidebar, or in the chat's top bar when the sidebar is a closed drawer (see startRename). */
function renameFromMenu(): void {
    renameCurrentChat();
}

/** Close the dialogs on top (palette, shortcut sheet…) before acting on the window. */
function closeDismissableOverlays(): void {
    for (let top = topOverlay(); top && top.dismissable !== false; top = topOverlay()) closeOverlay();
}

function runShellCommand(command: ShellCommand): void {
    // The setup walkthrough covers the window: nothing else until it's done.
    if (isOnboardingOpen()) return;
    switch (command) {
        case 'palette':
            togglePalette();
            return;
        case 'shortcuts':
            openShortcuts();
            return;
        case 'onboarding':
            replayOnboarding();
            return;
    }
    closeDismissableOverlays();
    switch (command) {
        case 'newChat':
            newChatInCurrent();
            break;
        case 'find':
            openFind();
            break;
        case 'renameChat':
            renameFromMenu();
            break;
        case 'clearChat':
            clearCurrentChat();
            break;
        case 'toggleSidebar':
            toggleSidebar();
            break;
        case 'settings':
            openWebviewRoute('/settings', { tab: 'general' });
            break;
    }
}

function applyPrefs(prefs: ShellPreferences | undefined): void {
    if (!prefs) return;
    S.prefs = prefs;
    S.loaded.prefs = true;
    // Motion (Settings › Appearance): the shell's and the webview's CSS
    // read it; no attribute = follow the OS.
    if (prefs.motion === 'reduce' || prefs.motion === 'full') document.documentElement.setAttribute('data-motion', prefs.motion);
    else document.documentElement.removeAttribute('data-motion');
    if (typeof prefs.sidebarCollapsed === 'boolean') S.collapsed = prefs.sidebarCollapsed;
    soon('sidebar');
    broadcastState(); // Settings shows them
    refreshOnboarding();
    maybeStartOnboarding();
}

if (api) {
    api.onWorkspaceListUpdate((update) => {
        applyWorkspaceList(update);
        soon('sidebar', 'main');
        broadcastState();
        refreshOnboarding();
        maybeStartOnboarding();
    });
    api.onChatListUpdate((update) => {
        applyChatList(update);
        soon('sidebar');
        broadcastState();
        chatViewed(S.selectedChatId);
    });
    api.onWelcomeData((data) => {
        S.recents = data.recentWorkspaces ?? [];
        S.loaded.recents = true;
        soon('main');
        broadcastState();
        refreshOnboarding();
        maybeStartOnboarding();
    });
    api.onProviderSummary((summary) => {
        applyProviders(summary);
        soon('sidebar');
    });
    api.onSidebarCollapseChanged((data) => {
        S.collapsed = data.collapsed;
        soon('sidebar');
    });
    // "Toggle inner sidebar" (menu / the webview's narrow-layout button).
    api.onSidebarToggle(() => toggleSidebar());
    // Ctrl+Tab / Ctrl+Shift+Tab / Mod+1…9 from the menu.
    api.onChatNavigate((data) => {
        if (!isOnboardingOpen()) navigateChats(data.direction, data.index);
    });
    // File › Add Workspace… (menu).
    api.onTriggerCreateSession(() => addWorkspace());
    // Palette, find, shortcuts, new chat, rename, sidebar (menu accelerators).
    api.onShellCommand((data) => {
        if (data && typeof data.command === 'string') runShellCommand(data.command);
    });
    api.onWorkspaceEvent((event: WorkspaceEvent) => {
        if (event.type === 'auto-slept') {
            toast({
                icon: 'moon',
                title: `${event.name} is sleeping`,
                text: event.reason === 'limit'
                    ? 'Its ECA server was stopped to keep the number of awake workspaces down. Opening one of its chats wakes it.'
                    : 'Its ECA server was stopped after a while without activity. Opening one of its chats wakes it.',
                actions: [{ label: 'Wake now', act: () => api?.wakeWorkspace(event.workspaceId) }],
                timeout: 6000,
            });
        } else if (event.type === 'add-failed') {
            toast({
                kind: 'danger',
                icon: 'alertCircle',
                title: event.reason === 'not-found' ? 'Folder not found' : 'Not a folder',
                text: `${event.path} can't be opened as a workspace.`,
                timeout: 6000,
            });
        } else if (event.type === 'queue-full') {
            toast({
                kind: 'approval',
                icon: 'alert',
                title: `${event.name} is still starting`,
                text: 'It got more requests than it can hold until its server is ready, so the latest ones were dropped. Try again once it’s running.',
                actions: [{ label: 'Logs', act: () => openWebviewRoute('/settings', { tab: 'logs' }) }],
                timeout: 9000,
            });
        }
    });
    api.getPreferences().then(applyPrefs).catch((err) => {
        console.error('[Shell] Failed to load preferences:', err);
    });
    api.onPreferencesUpdated((prefs) => applyPrefs(prefs));
    api.getAppInfo().then((info) => {
        S.appInfo = info;
        broadcastState();
    }).catch(() => { /* About shows no version */ });
    // User themes for Settings › Appearance (theme-bootstrap applies them).
    const applyThemes = (data: { dir?: string; themes?: typeof S.themes } | undefined): void => {
        S.themes = data?.themes ?? [];
        S.themesDir = data?.dir ?? '';
        broadcastState();
        refreshOnboarding();
    };
    api.themes?.list().then(applyThemes).catch(() => { /* no user themes */ });
    api.themes?.onUpdated(applyThemes);
}

// Keep relative times ("5m", "2h") fresh.
setInterval(() => soon('sidebar'), 60_000);

// Re-render on resize: the sidebar switches to a drawer on narrow windows.
let wasNarrow = innerWidth <= NARROW_PX;
window.addEventListener('resize', () => {
    const narrow = innerWidth <= NARROW_PX;
    if (narrow !== wasNarrow) {
        wasNarrow = narrow;
        if (!narrow) S.drawerOpen = false;
        soon('sidebar');
    }
});

renderNow();
