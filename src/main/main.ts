import { app, BrowserWindow, dialog, ipcMain, nativeTheme, session, shell, systemPreferences } from 'electron';
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import path from 'path';
import * as fs from 'fs';
import { createBridge } from './bridge';
import { ChatCache } from './chat-cache';
import { ChatMetaStore } from './chat-meta-store';
import { attachContextMenu } from './context-menu';
import { getLogStore } from './log-store';
import { createMenu } from './menu';
import { NotificationCenter } from './notifications';
import { OnboardingServer } from './onboarding';
import { isPermissionAllowed } from './permissions';
import { setupAutoUpdater } from './updater';
import { SessionManager } from './session-manager';
import { SessionStore } from './session-store';
import type { Preferences} from './preferences-store';
import { PreferencesStore, isValidTheme } from './preferences-store';
import { sanitizeExternalUrl } from './security/url-allowlist';
import { resolveShellEnv } from './shell-env';
import { ThemeStore } from './themes';
import { WorkspaceController } from './workspaces';

// Canonical Electron idiom: `app.isPackaged` is true only in production
// builds (electron-builder output). Switching from `NODE_ENV==='development'`
// fixes the dev-mode regression where the `"dev"` npm script never exports
// NODE_ENV and thus lost dev-only affordances (DevTools menu, etc.).
// See code-review M-1.
const IS_DEV = !app.isPackaged;

// In dev mode the webview is served by a live Vite dev server (default
// `http://localhost:5173`). The URL is env-overridable so a single
// running webview can be shared across multiple ECA clients (desktop +
// vscode + intellij) — start the desktop alone via `npm run dev:app`
// and point it elsewhere with e.g. `ECA_WEBVIEW_URL=http://localhost:6000`.
// In production (`app.isPackaged`) the bundled `file://` build is used
// instead and this constant is ignored.
const WEBVIEW_DEV_URL = process.env.ECA_WEBVIEW_URL ?? 'http://localhost:5173';

// Set the application name explicitly so macOS shows "ECA" in the menu bar,
// dock, and About dialog instead of the default "Electron" during development.
app.name = 'ECA';

// On Linux without proper GPU drivers (e.g. VMs, some Wayland compositors),
// hardware acceleration can crash the GPU process. Detect and disable if needed.
if (process.platform === 'linux' && process.env.ECA_DISABLE_GPU) {
  app.disableHardwareAcceleration();
}

// macOS toolbar constants — traffic lights are vertically centered within
// this height.  The same value is used in the renderer (CSS custom property
// --toolbar-h) to position the sidebar toggle button at the same level.
const TOOLBAR_HEIGHT = 38;           // px – height of our custom toolbar zone
const TRAFFIC_LIGHTS_HEIGHT = 16;    // px – native macOS button height

function createWindow(backgroundColor = '#0c0c0c'): BrowserWindow {
  const isMac = process.platform === 'darwin';
  const mainWindow = new BrowserWindow({
    width: 1100,
    height: 750,
    minWidth: 500,
    minHeight: 400,
    // macOS: use 'hidden' (not 'hiddenInset') to get full control over
    // traffic-light positioning without the extra OS-applied inset offset.
    // Linux/Windows: keep the native chrome ('default') so the native
    // application menu bar (File, View, About, ...) remains visible.
    titleBarStyle: isMac ? 'hidden' : 'default',
    // trafficLightPosition is a macOS-only option; gate it explicitly
    // instead of relying on Electron to ignore it on other platforms.
    ...(isMac
      ? {
          trafficLightPosition: {
            x: 15,
            y: Math.floor((TOOLBAR_HEIGHT - TRAFFIC_LIGHTS_HEIGHT) / 2),
          },
        }
      : {}),
    frame: isMac ? false : true,
    // Painted before the page: match the theme to avoid a flash.
    backgroundColor,
    icon: path.join(__dirname, '../resources/icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Sandbox the renderer: any compromise in the webview bundle can
      // no longer access full Node via the preload context. See audit
      // finding C1. Preload uses only contextBridge + ipcRenderer, both
      // of which remain available under sandbox.
      sandbox: true,
      // Asserted explicitly instead of relying on the Electron 33
      // default (defensive against future default changes).
      webSecurity: true,
      // Forward the dev-mode flag and the webview URL to the renderer
      // via process.argv so `index-bootstrap.ts` can decide whether to
      // load the React bundle from the Vite dev server (HMR) or the
      // local `eca-webview/dist` build (production / one-shot dev).
      // The preload reads them and re-exposes via contextBridge.
      additionalArguments: [
        `--eca-is-dev=${IS_DEV ? '1' : '0'}`,
        `--eca-webview-url=${WEBVIEW_DEV_URL}`,
      ],
    },
  });

  // Always load the desktop shell (sidebar, empty state, overlays,
  // traffic-light titlebar) via file://. The React bundle from eca-webview is sourced
  // dynamically by `index-bootstrap.ts` — from the Vite dev server in dev
  // mode, or from the local `eca-webview/dist` build in production. This
  // lets `npm run dev:app` connect to a webview running elsewhere (shared
  // with eca-vscode / eca-intellij), mirroring those clients' patterns.
  mainWindow.loadFile(path.join(__dirname, '../src/renderer/index.html'));

  // Open external links in the default browser — but only allowlisted
  // schemes (http/https/mailto). Without this filter the webview could
  // trigger shell.openExternal against javascript:, file:, vscode: or
  // arbitrary custom URL handlers. See audit finding C3.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const safe = sanitizeExternalUrl(url);
    if (safe) {
      shell.openExternal(safe).catch((err) => {
        console.warn('[Main] shell.openExternal failed:', err);
      });
    } else {
      console.warn('[Main] Blocked window-open with disallowed URL:', url);
    }
    return { action: 'deny' };
  });

  // Block all in-window navigation away from the app origin. Combined
  // with the window-open allowlist above this covers both `target=_blank`
  // (setWindowOpenHandler) and link clicks / location.href assignments
  // (will-navigate). Audit finding H1.
  const allowedOrigins = new Set<string>();
  if (IS_DEV) allowedOrigins.add(new URL(WEBVIEW_DEV_URL).origin);
  // Production uses file:// — navigations within file:// are usually
  // harmless but we still deny hop-off to other origins.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    try {
      const target = new URL(url);
      const isFileProto = target.protocol === 'file:';
      const isAllowedOrigin = allowedOrigins.has(target.origin);
      if (!isFileProto && !isAllowedOrigin) {
        event.preventDefault();
        console.warn('[Main] Blocked will-navigate to:', url);
      }
    } catch {
      event.preventDefault();
    }
  });

  return mainWindow;
}

async function main(): Promise<void> {
  // Windows taskbar identity (grouping, pinning, future notifications)
  // must be set explicitly and match the installer appId from
  // electron-builder.yml.
  if (process.platform === 'win32') {
    app.setAppUserModelId('dev.eca.desktop');
  }

  // Single instance: a second launch (double-clicked shortcut on Windows,
  // typically) would share ~/.eca-desktop — sessions.json, logs,
  // concurrent binary downloads — with the first one. Defer to the
  // existing instance, which focuses its window on `second-instance`.
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }

  await app.whenReady();

  // Deny every permission request (notifications, camera, geolocation,
  // etc.) but the microphone for the main window's page, which records
  // voice dictation, and its clipboard writes, which the copy buttons
  // make (see permissions.ts); silently-granted permissions are a common
  // Electron foot-gun. Audit finding H2. Set before any window exists:
  // until the main one does, everything is denied.
  let mainWebContentsId: number | null = null;
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    if (!isPermissionAllowed(permission, details, webContents.id === mainWebContentsId)) {
      callback(false);
      return;
    }
    // macOS asks the user once for the microphone; denied there, the
    // webview tells them.
    if (permission === 'media' && process.platform === 'darwin') {
      systemPreferences.askForMediaAccess('microphone').then(callback, () => callback(false));
      return;
    }
    callback(true);
  });

  // Inject a Content-Security-Policy header for loaded resources — the
  // <meta> tag in index.html doesn't apply to the dev Vite URL, and
  // header-level CSP is harder to bypass via content injection. Keeping
  // 'unsafe-inline' on style-src is intentional (React inline styles);
  // script-src is locked to 'self'. Audit finding C2.
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const url = details.url;
    // The desktop shell is always loaded via file:// (see createWindow).
    // Only inject CSP on those responses; external origins (docs, login
    // flows) are opened in the OS browser via shell.openExternal. Keep
    // the match tight to avoid injecting CSP onto unrelated localhost
    // services the user may have running. See code-review M-3.
    if (!url.startsWith('file://')) return callback({});
    // In dev mode the file:// shell loads the React bundle (and React
    // Refresh preamble) cross-origin from the Vite dev server. That
    // requires script-src/style-src/img-src/font-src to allow
    // http://localhost:*, plus 'unsafe-inline' + 'unsafe-eval' for
    // Vite's preamble + HMR module wrapping. Production stays strict.
    const csp = IS_DEV
      ? "default-src 'self' http://localhost:*; "
        + "script-src 'self' 'unsafe-inline' 'unsafe-eval' http://localhost:*; "
        + "style-src 'self' 'unsafe-inline' http://localhost:*; "
        + "img-src 'self' data: blob: http://localhost:*; "
        + "font-src 'self' data: http://localhost:*; "
        + "connect-src 'self' ws://localhost:* http://localhost:*; "
        + "object-src 'none'; "
        + "base-uri 'self';"
      : "default-src 'self'; "
        + "script-src 'self'; "
        + "style-src 'self' 'unsafe-inline'; "
        + "img-src 'self' data: blob:; "
        + "font-src 'self' data:; "
        + "connect-src 'self'; "
        + "object-src 'none'; "
        + "base-uri 'self';";
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [csp],
      },
    });
  });

  // On macOS, the dock icon in dev mode defaults to the Electron logo.
  // Explicitly set it to the ECA icon so it matches production builds.
  // `app.dock` is typed as optional since Electron 41 (it's macOS-only),
  // so guard accordingly.
  if (process.platform === 'darwin' && app.dock) {
    app.dock.setIcon(path.join(__dirname, '../resources/icon.png'));
  }

  // Right-click menu (Copy, plus Cut/Paste/… in text fields) for every
  // window — main, preferences, input dialog — registered before the
  // first one is created. Other webContents types (e.g. DevTools, which
  // has its own menu) are skipped.
  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() === 'window') attachContextMenu(contents);
  });

  const preferencesStore = new PreferencesStore();

  // User themes (~/.config/eca-desktop/themes, #24): watched; changes are
  // pushed to the renderer, which re-applies the selected one live.
  let sendThemes: () => void = () => {};
  const themeStore = new ThemeStore(() => {
    syncNativeTheme();
    sendThemes();
  });

  // Set once the window exists: its background (shown while resizing or
  // before the page paints) follows the theme too.
  let themedWindow: BrowserWindow | null = null;

  /** Native UI (menus, dialogs, scrollbars, prefers-color-scheme) follows the app theme. */
  function syncNativeTheme(): void {
    const theme = preferencesStore.get().theme ?? 'dark';
    nativeTheme.themeSource = theme === 'light' || theme === 'dark' || theme === 'system'
      ? theme
      : (themeStore.find(theme)?.base ?? 'dark');
    syncWindowBackground();
  }

  function syncWindowBackground(): void {
    if (themedWindow && !themedWindow.isDestroyed()) themedWindow.setBackgroundColor(windowBackground());
  }
  syncNativeTheme();
  // `system`: the OS switched between light and dark.
  nativeTheme.on('updated', syncWindowBackground);

  function windowBackground(): string {
    const theme = preferencesStore.get().theme ?? 'dark';
    const custom = themeStore.find(theme);
    if (custom?.preview.background.startsWith('#')) return custom.preview.background;
    return nativeTheme.shouldUseDarkColors ? '#0c0c0c' : '#ffffff';
  }

  const mainWindow = createWindow(windowBackground());
  mainWebContentsId = mainWindow.webContents.id;
  themedWindow = mainWindow;

  sendThemes = () => {
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('themes-updated', { dir: themeStore.dir, themes: themeStore.list() });
    }
  };

  // Surface the running app when the user launches a second instance
  // (see requestSingleInstanceLock above).
  app.on('second-instance', () => {
    const win = !mainWindow.isDestroyed()
      ? mainWindow
      : BrowserWindow.getAllWindows()[0];
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });

  // Initialize the log store BEFORE the session manager so the earliest
  // server-lifecycle messages (download, version check, start errors)
  // are captured. The store is safe to access after app.whenReady().
  const logStore = getLogStore();

  // Stream every new log entry to the webview as a `server-message` so
  // the Logs tab can render them live. `server-message` is already the
  // existing fan-out channel consumed by eca-webview via `useWebviewListener`
  // (see eca-webview/src/pages/RootWrapper.tsx).
  logStore.subscribe((entry) => {
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('server-message', {
        type: 'logs/appended',
        data: entry,
      });
    }
  });

  // Warm up the shell-env resolver early (fire-and-forget) so the first
  // session-create reuses the cached result rather than paying the
  // shell-startup cost (typically 1–3s) during ECA spawn. Routes its
  // diagnostic output through the LogStore so it surfaces in the Logs
  // tab alongside other server-lifecycle events. See `shell-env.ts` for
  // the rationale (macOS/Linux GUI apps inherit launchd's truncated
  // PATH, missing brew / asdf / nvm / fnm / pnpm / ...).
  {
    const prefs = preferencesStore.get();
    void resolveShellEnv({
      enabled: prefs.resolveShellEnv !== false,
      timeoutMs: prefs.shellEnvResolutionTimeoutMs,
      onLog: (msg) => logStore.append({
        source: 'desktop',
        text: `[ShellEnv] ${msg}`,
      }),
    });
  }

  createMenu(mainWindow);

  const sessionManager = new SessionManager(preferencesStore);
  const sessionStore = new SessionStore();
  const chatMeta = new ChatMetaStore();
  const chatCache = new ChatCache();
  const bridge = createBridge(mainWindow, sessionManager, { chatMeta, chatCache, preferences: () => preferencesStore.get() });
  const workspaces = new WorkspaceController({
    mainWindow,
    sessionManager,
    sessionStore,
    preferencesStore,
    chatCache,
    bridge,
  });
  workspaces.registerIpc();

  // First-run setup: a short-lived server to download eca and log into providers.
  const onboarding = new OnboardingServer(mainWindow, preferencesStore);
  onboarding.registerIpc();

  // Background chats finishing, approvals waiting, crashed servers:
  // toasts, or OS notifications while the window is in the background.
  new NotificationCenter({ mainWindow, preferencesStore, sessionManager });

  // ── User themes IPC ──
  // Read-only channels (themes:list, preferences:get, app:info) answer
  // any window — the input dialog themes itself with them; the ones that
  // change something only answer the main window.
  const fromMainWindow = (event: IpcMainInvokeEvent | IpcMainEvent): boolean =>
    !mainWindow.isDestroyed() && event.sender.id === mainWindow.webContents.id;
  // Re-reads the folder: a safety net for file systems where watching
  // is unreliable (network mounts…).
  ipcMain.handle('themes:list', () => ({ dir: themeStore.dir, themes: themeStore.refresh() }));
  ipcMain.handle('themes:open-folder', async (event) => {
    if (!fromMainWindow(event)) return { ok: false, error: 'Rejected' };
    try {
      const dir = themeStore.ensureDir();
      const error = await shell.openPath(dir);
      return error ? { ok: false, error } : { ok: true, dir };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipcMain.handle('themes:import', async (event) => {
    if (!fromMainWindow(event)) return { ok: false, error: 'Rejected' };
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Import a theme',
      properties: ['openFile'],
      filters: [{ name: 'ECA Desktop theme', extensions: ['json'] }],
    });
    if (result.canceled || result.filePaths.length === 0) return { ok: false, canceled: true };
    return themeStore.importFile(result.filePaths[0]);
  });

  // ── Preferences IPC (request/response) ──
  ipcMain.handle('preferences:get', (): Preferences => preferencesStore.get());

  ipcMain.handle('preferences:set', (event, patch: Partial<Preferences>) => {
    if (!fromMainWindow(event)) return { ok: false, error: 'Rejected' };
    // Validate server binary path before persisting.
    if (patch && typeof patch.serverBinaryPath === 'string' && patch.serverBinaryPath.trim() !== '') {
      const candidate = patch.serverBinaryPath.trim();
      if (!fs.existsSync(candidate)) {
        return { ok: false, error: `File does not exist: ${candidate}` };
      }
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) {
          return { ok: false, error: `Not a regular file: ${candidate}` };
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Could not stat file' };
      }
      if (process.platform !== 'win32') {
        try {
          fs.accessSync(candidate, fs.constants.X_OK);
        } catch {
          return { ok: false, error: `File is not executable: ${candidate}` };
        }
      } else if (!candidate.toLowerCase().endsWith('.exe')) {
        // Windows has no executable bit to check, and spawn() without a
        // shell can't run .cmd/.bat launchers (EINVAL on Node >= 20), so
        // require a real executable.
        return { ok: false, error: `Not a Windows executable (.exe): ${candidate}` };
      }
    }

    // Validate theme value when provided.
    if (patch && patch.theme !== undefined && !isValidTheme(patch.theme)) {
      return { ok: false, error: `Invalid theme: ${String(patch.theme)}` };
    }

    const preferences = preferencesStore.set(patch);
    if (patch && 'theme' in patch) syncNativeTheme();

    // Broadcast to every open window so any watcher can refresh.
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send('preferences-updated', preferences);
      }
    }

    return { ok: true, preferences };
  });

  ipcMain.handle('preferences:pick-binary', async (event) => {
    if (!fromMainWindow(event)) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      title: 'Select ECA server binary',
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  // Versions for Settings › About.
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    platform: process.platform,
  }));

  // ── Sidebar collapse ──
  function toggleSidebarCollapse(): void {
    const current = preferencesStore.get().sidebarCollapsed ?? false;
    const next = !current;
    preferencesStore.set({ sidebarCollapsed: next });
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send('sidebar-collapse-changed', { collapsed: next });
      }
    }
  }

  // The menu's View › Toggle Sidebar goes through the renderer shell
  // (drawer on narrow windows), which calls back here.
  ipcMain.on('sidebar-collapse-toggle', (event) => {
    if (fromMainWindow(event)) toggleSidebarCollapse();
  });

  mainWindow.webContents.on('did-finish-load', () => {
    workspaces.sendWelcomeData();
    // Send initial sidebar collapse state so the renderer can apply it before first paint
    const collapsed = preferencesStore.get().sidebarCollapsed ?? false;
    mainWindow.webContents.send('sidebar-collapse-changed', { collapsed });
  });

  // Bring back the sidebar workspaces from the last run (asleep), waking
  // the one that was active; then keep idle background ones asleep.
  workspaces.restore();
  workspaces.startAutoSleep();

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      const newWindow = createWindow();
      createMenu(newWindow);
      // Bridge and sessions are managed separately
    }
  });

  if (!IS_DEV) {
    setupAutoUpdater(mainWindow);
  }

  // Dev mode: watch renderer + webview dist files and auto-reload the window.
  //
  // NB: `fs.watch(dir, { recursive: true })` is not supported on Linux and
  // throws `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM` on recent Node versions,
  // so the original implementation broke live-reload for Linux developers.
  // We now walk the renderer directory and watch each subdirectory
  // individually, which works uniformly across macOS / Linux / Windows
  // without adding a chokidar dependency to the runtime bundle.
  if (!app.isPackaged) {
    const fs = require('fs');
    let reloadTimer: ReturnType<typeof setTimeout> | null = null;
    const activeWatchers: Array<ReturnType<typeof fs.watch>> = [];

    const scheduleReload = (source: string, filename: string) => {
      if (reloadTimer) clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        console.log(`[Dev] ${source} file changed: ${filename}, reloading…`);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.reload();
        }
      }, 500);
    };

    const watchDirNonRecursive = (dir: string, source: string, filter?: (f: string) => boolean): void => {
      try {
        const watcher = fs.watch(dir, (_event: string, filename: string | null) => {
          if (!filename) return;
          if (filter && !filter(filename)) return;
          scheduleReload(source, filename);
        });
        activeWatchers.push(watcher);
      } catch (err) {
        console.warn(`[Dev] Could not watch ${dir}:`, err);
      }
    };

    const walkAndWatch = (root: string, source: string, filter?: (f: string) => boolean): void => {
      const visit = (dir: string): void => {
        watchDirNonRecursive(dir, source, filter);
        let entries: fs.Dirent[] = [];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch { return; }
        for (const entry of entries) {
          if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
            visit(path.join(dir, entry.name));
          }
        }
      };
      visit(root);
    };

    // Watch renderer files (shell, theme, index.html, bootstraps).
    const rendererDir = path.join(__dirname, '../src/renderer');
    walkAndWatch(rendererDir, 'Renderer');

    // Watch webview dist (vite build --watch output) — non-recursive is fine,
    // vite writes everything to a single `assets/` directory.
    const webviewDistDir = path.join(__dirname, '../eca-webview/dist/assets');
    watchDirNonRecursive(webviewDistDir, 'Webview', (f) => f.endsWith('.js') || f.endsWith('.css'));

    // Tear down on window close so we don't leak watchers when the
    // window is recreated via `activate`.
    app.on('before-quit', () => {
      for (const w of activeWatchers) {
        try { w.close(); } catch { /* noop */ }
      }
    });

    console.log('[Dev] Watching renderer + webview files for live reload');
  }

  // Graceful shutdown of every ECA server before the app exits.
  //
  // Electron's `before-quit` is synchronous from the event loop's
  // perspective: an unawaited async handler lets the process exit while
  // JSON-RPC `shutdown`/`exit` is still in flight, leaving the spawned
  // `eca` child as an orphan. We `event.preventDefault()`, await every
  // session's stop() (with its own SIGKILL escalation), and only then
  // call `app.exit()` to actually terminate. See audit finding S4.
  // Every quit request is held back while that runs (⌘Q twice, the last
  // window closing…); `app.exit()` doesn't emit `before-quit`.
  let quitting = false;
  app.on('before-quit', (event) => {
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    // Persist what the next launch restores (selection, activity), turn
    // deletions still in their undo window into pending deletes, and
    // write the chat cache before the servers go away.
    workspaces.stopAutoSleep();
    workspaces.persistNow();
    bridge.flushPendingDeletes();
    bridge.flushChatCache();
    chatCache.flush();
    const OVERALL_QUIT_DEADLINE_MS = 8_000;
    const stops = sessionManager.getAllSessions().map(
      (s) => s.ecaServer.stop().catch((err) => {
        console.error('[Main] Error stopping session on quit:', err);
      }),
    );
    stops.push(onboarding.stop());
    themeStore.dispose();
    const deadline = new Promise<void>((resolve) =>
      setTimeout(resolve, OVERALL_QUIT_DEADLINE_MS),
    );
    Promise.race([Promise.all(stops).then(() => undefined), deadline]).then(() => {
      app.exit(0);
    });
  });
}

main().catch(console.error);
