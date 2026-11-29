import { app, Menu, shell } from 'electron';
import type { BrowserWindow } from 'electron';
import { DOCS_URL, ISSUES_URL } from './constants';
import * as editorActions from './editor-actions';
import { getLogStore } from './log-store';

// Use `app.isPackaged` instead of `NODE_ENV` so dev-only affordances
// (DevTools, etc.) work under `npm run dev` regardless of environment
// variables. See code-review M-1.
const IS_DEV = !app.isPackaged;

export function createMenu(mainWindow: BrowserWindow) {
    const isMac = process.platform === 'darwin';

    // Forward a message to the webview (consumed by RootWrapper via
    // `useWebviewListener`). Used for every menu item whose target lives
    // inside the React chat UI.
    const sendWebview = (type: string, data: unknown = {}) => {
        if (!mainWindow.isDestroyed()) {
            mainWindow.webContents.send('server-message', { type, data });
        }
    };

    // Raw IPC to the renderer shell, bypassing the webview bridge. Used for
    // chat navigation (the shell's sidebar owns the authoritative chat
    // ordering), shell commands and the native "open folder" dialog.
    const sendRenderer = (channel: string, payload?: unknown) => {
        if (!mainWindow.isDestroyed()) {
            mainWindow.webContents.send(channel, payload);
        }
    };

    // Commands the renderer shell carries out (src/renderer/shell.ts):
    // the palette, find bar, shortcut sheet, sidebar rename… live there.
    const shellCommand = (command: string) => sendRenderer('shell-command', { command });

    // Hidden menu items register `CmdOrCtrl+1..9` as "jump to chat N"
    // accelerators without cluttering the menu bar. `visible: false` keeps
    // them invisible but functional.
    const jumpToChatItems: Electron.MenuItemConstructorOptions[] = [];
    for (let i = 1; i <= 9; i++) {
        jumpToChatItems.push({
            label: `Go to Chat ${i}`,
            accelerator: `CmdOrCtrl+${i}`,
            visible: false,
            click: () => sendRenderer('chat-navigate', { direction: 'index', index: i - 1 }),
        });
    }

    const template: Electron.MenuItemConstructorOptions[] = [
        // App menu (macOS only)
        ...(isMac ? [{
            label: app.name,
            submenu: [
                { role: 'about' as const },
                { type: 'separator' as const },
                {
                    // The in-app Settings (app preferences, providers, MCP,
                    // workspaces, server, logs, config).
                    label: 'Settings…',
                    accelerator: 'Cmd+,',
                    click: () => shellCommand('settings'),
                },
                { type: 'separator' as const },
                { role: 'services' as const },
                { type: 'separator' as const },
                { role: 'hide' as const },
                { role: 'hideOthers' as const },
                { role: 'unhide' as const },
                { type: 'separator' as const },
                { role: 'quit' as const },
            ],
        }] : []),

        // File menu
        {
            label: 'File',
            submenu: [
                {
                    label: 'New Chat',
                    accelerator: 'CmdOrCtrl+N',
                    click: () => shellCommand('newChat'),
                },
                {
                    label: 'Add Workspace…',
                    accelerator: 'CmdOrCtrl+O',
                    click: () => sendRenderer('trigger-create-session'),
                },
                {
                    // The former "New Session…" shortcut, kept for muscle memory.
                    label: 'Add Workspace (alternate)',
                    accelerator: 'CmdOrCtrl+Shift+N',
                    visible: false,
                    click: () => sendRenderer('trigger-create-session'),
                },
                { type: 'separator' },
                {
                    label: 'Rename Chat',
                    accelerator: 'F2',
                    click: () => shellCommand('renameChat'),
                },
                {
                    label: 'Export Chat…',
                    accelerator: 'CmdOrCtrl+Shift+E',
                    click: () => sendWebview('chat/exportCurrent'),
                },
                {
                    label: 'Clear Chat',
                    accelerator: 'CmdOrCtrl+Shift+K',
                    click: () => sendWebview('chat/clearCurrent'),
                },
                // No "Close Chat" on Cmd/Ctrl+W any more (#9): chats live in
                // the sidebar, and that key closing one by accident lost the
                // user's place.
                { type: 'separator' },
                {
                    label: 'Close Window',
                    accelerator: 'CmdOrCtrl+Shift+W',
                    click: () => mainWindow.close(),
                },
                ...(isMac ? [] : [
                    { type: 'separator' as const },
                    {
                        label: 'Settings…',
                        accelerator: 'Ctrl+,',
                        click: () => shellCommand('settings'),
                    },
                    { type: 'separator' as const },
                    { role: 'quit' as const },
                ]),
            ],
        },

        // Edit menu
        {
            label: 'Edit',
            submenu: [
                { role: 'undo' },
                { role: 'redo' },
                { type: 'separator' },
                { role: 'cut' },
                { role: 'copy' },
                { role: 'paste' },
                { role: 'selectAll' },
            ],
        },

        // View menu
        //
        // NOTE: resetZoom/zoomIn/zoomOut roles are intentionally omitted.
        // The webview owns `CmdOrCtrl+(+/-/0)` via RootWrapper's document-
        // level keydown listener (font scale, persisted to localStorage).
        // Leaving the Electron roles in would double-fire on the same keys.
        {
            label: 'View',
            submenu: [
                {
                    label: 'Search Chats & Actions…',
                    accelerator: 'CmdOrCtrl+K',
                    click: () => shellCommand('palette'),
                },
                {
                    label: 'Find in Chat…',
                    accelerator: 'CmdOrCtrl+F',
                    click: () => shellCommand('find'),
                },
                { type: 'separator' },
                {
                    // Collapses the sidebar to a rail; on narrow windows,
                    // opens / closes the sidebar drawer instead.
                    label: 'Toggle Sidebar',
                    accelerator: 'CmdOrCtrl+B',
                    click: () => shellCommand('toggleSidebar'),
                },
                {
                    // The chat's side panel (changes, tasks, context),
                    // which lives in the webview (DesktopWorkbench).
                    label: 'Toggle Side Panel',
                    accelerator: 'CmdOrCtrl+Alt+B',
                    click: () => sendWebview('desktop/toggleSidePanel'),
                },
                { type: 'separator' },
                { role: 'reload' },
                { role: 'forceReload' },
                // DevTools is a dev-only affordance; hide it from release
                // builds to reduce the attack/confusion surface for end users.
                ...(IS_DEV ? [{ role: 'toggleDevTools' as const }] : []),
                { type: 'separator' },
                { role: 'togglefullscreen' },
                { type: 'separator' },
                {
                    label: 'View Logs',
                    // Re-uses the existing `navigateTo` listener in
                    // RootWrapper; Settings reads `location.state.tab`
                    // to pick the initial tab.
                    click: () => sendWebview('navigateTo', {
                        path: '/settings',
                        state: { tab: 'logs' },
                    }),
                },
                {
                    label: 'Open Global Config…',
                    click: () => editorActions.openGlobalConfig(),
                },
            ],
        },

        // Chat menu
        {
            label: 'Chat',
            submenu: [
                {
                    label: 'Focus Prompt',
                    accelerator: 'CmdOrCtrl+L',
                    click: () => sendWebview('chat/focusPrompt'),
                },
                {
                    label: 'Stop Generation',
                    accelerator: 'CmdOrCtrl+.',
                    click: () => sendWebview('chat/stopCurrent'),
                },
                { type: 'separator' },
                {
                    label: 'Next Chat',
                    accelerator: 'Ctrl+Tab',
                    click: () => sendRenderer('chat-navigate', { direction: 'next' }),
                },
                {
                    label: 'Previous Chat',
                    accelerator: 'Ctrl+Shift+Tab',
                    click: () => sendRenderer('chat-navigate', { direction: 'prev' }),
                },
                ...jumpToChatItems,
            ],
        },

        // Window menu
        {
            label: 'Window',
            submenu: [
                { role: 'minimize' },
                { role: 'zoom' },
                ...(isMac ? [
                    { type: 'separator' as const },
                    { role: 'front' as const },
                ] : []),
            ],
        },

        // Help menu
        {
            label: 'Help',
            submenu: [
                {
                    label: 'Keyboard Shortcuts',
                    accelerator: 'CmdOrCtrl+/',
                    click: () => shellCommand('shortcuts'),
                },
                { type: 'separator' },
                {
                    label: 'ECA Documentation',
                    click: () => {
                        shell.openExternal(DOCS_URL);
                    },
                },
                {
                    label: 'Report Issue',
                    click: () => {
                        shell.openExternal(ISSUES_URL);
                    },
                },
                {
                    // The first-run walkthrough: server, providers, theme, first workspace.
                    label: 'Replay Onboarding…',
                    click: () => shellCommand('onboarding'),
                },
                { type: 'separator' },
                {
                    label: 'Open Logs Folder',
                    // Reveals `eca-server.log` in the OS file manager
                    // so the file can be attached to bug reports.
                    click: () => {
                        const file = getLogStore().logFilePath();
                        if (file) shell.showItemInFolder(file);
                    },
                },
            ],
        },
    ];

    const menu = Menu.buildFromTemplate(template);
    Menu.setApplicationMenu(menu);
}
