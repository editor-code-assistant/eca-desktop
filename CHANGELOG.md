# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]
### Added
- Workspaces that stay: the sidebar keeps your workspaces across
  restarts, and each one only runs its ECA server when needed. A
  sleeping workspace still lists its chats; opening one wakes it up.
  Idle background workspaces go to sleep after 30 minutes and at most 3
  stay awake (both configurable in Settings › General, or off). Each
  workspace shows its state — starting (with download and init
  progress), running, sleeping, or failed with the reason and Retry /
  Open config / Logs — and has a menu to wake, sleep, restart, reveal,
  copy its path, move it up or down, or remove it. ECA reopens the last
  chat on launch. A workspace running background jobs (say, a dev
  server the agent started) doesn't fall asleep, and when one wakes,
  chats deleted from another ECA client meanwhile leave its list (with
  a notice if you were opening one).
- Chats in the sidebar can be pinned, archived, renamed in place
  (double-click, F2 or the chat's title; saved on the server) and
  deleted with an undo toast (or a confirmation, see Settings). Chats
  show when they're running or waiting for an approval, get an unread
  dot when they finish while you look elsewhere, and show how long ago
  they were used. The collapsed sidebar becomes a rail of workspace
  avatars with their status.
- New chat screen: "New chat in ‹workspace›" with a workspace picker,
  prompt suggestions, the workspace's latest chats to continue and a
  search over all of them, plus a getting-started checklist.
- Chat top bar: the workspace and chat title (click to rename), status,
  usage, MCP servers, find, timeline and the chat menu (pin, export,
  clear, archive, delete).
- Composer: labelled Agent, Model (searchable, grouped by provider) and
  Effort pickers, and an "Ask first ⇄ Auto-approve" pill for the chat.
  It grows with long prompts up to 40% of the window, then scrolls.
  Messages typed while the workspace sleeps or starts are queued and
  sent once it's ready.
- Tool approvals get a full-width card showing the diff or command:
  Enter approves, Shift+Enter approves and remembers, Esc rejects, and
  "Approve all in this chat" trusts the rest of the chat.
- The chat uses the room of large windows: one column for the whole
  chat (messages, tool cards, code, tables, diffs, approvals, the tasks
  bar and the composer) that follows the window, 80% of the chat area
  from 52em up to 100em, with the text up to 12% bigger when it gets
  very wide. It used to stay a 52em column with empty margins on a
  maximized 2K window. Settings › Appearance › Chat width "Auto" (the
  default; Comfortable, Wide and Full still pin it) and "Grow the text
  with the chat". The whole chat area scrolls, wherever the pointer is,
  and long table cells wrap instead of making the table scroll
  sideways. Below a 1,100px window nothing changes.
- Side panel next to the chat (Ctrl/⌘+Alt+B, View › Toggle Side Panel,
  or the top bar's panel button, which counts the changed files while
  it's hidden): Changes lists the files the chat edited, subagents
  included, created (A) or modified (M), with each edit's diff, Show
  in chat and Open, and an edit waiting for approval first with
  Approve / Reject; Tasks shows the agent's plan; Context the
  context window and its breakdown, cost and plan usage, subagents,
  this chat's background jobs and the MCP servers (the top bar's usage
  and MCP chips open it). It opens by itself on wide windows (Settings ›
  Appearance › Side panel: Auto, Open or Closed), covers the chat on
  narrow ones (Esc closes it), and can be resized by its edge
  (double-click resets) or widened to half the window. File cards in
  the chat still expand in place and get a "Show in the side panel"
  button.
- Diffs go side by side when there's room (from 980px wide, in the
  chat's file cards and in the side panel), long lines wrapped; each
  diff can be pinned to Unified or Side by side.
- An outline of the chat in the left margin when the window leaves room
  for it: the prompts, what each turn edited, approvals waiting and the
  answers' headings. It marks the part being read and jumps there on
  click.
- Command palette (Ctrl/⌘+K): search the chats of every workspace
  (sleeping and archived ones too), workspaces, recent folders and
  actions. Typing a workspace name and a space searches only its chats;
  ">" lists actions.
- Find in chat (Ctrl/⌘+F) with a match count and next / previous (#8),
  a keyboard shortcuts sheet (Ctrl/⌘+/), and Ctrl/⌘+O to add a
  workspace.
- Unified, searchable Settings (Ctrl/⌘+,): General, Appearance,
  Keyboard shortcuts, Models & providers, MCP servers, Workspaces,
  Server, Background jobs, Logs, Config file and About.
- First-run setup: downloads the ECA server with progress (or points at
  your own binary), connects a model — API keys found in your
  environment, logins, API keys, device-code and browser flows, run by a
  short-lived setup server that starts no MCP server nor hook — then
  picks a theme and opens a first workspace, suggesting git repositories
  found in your code folders. Replay it from Help › Replay Onboarding…
  or Settings › About. Existing users (with a workspace or a recent
  folder) never see it.
- Notifications: a toast when a chat finishes in the background, needs
  your approval, or when a workspace's server crashes (with Restart /
  View logs); OS notifications instead while ECA is in the background.
  Each can be turned off in Settings › General.
- Appearance: a System theme that follows the OS, an accent color,
  interface and code fonts, chat width (Auto / Comfortable / Wide /
  Full) and a compact sidebar. Your own themes are JSON files in
  `~/.config/eca-desktop/themes` (colors, fonts and CSS variables over
  the Dark or Light base), listed in Settings › Appearance, applied live
  when you save them, and importable from there (#24). Keys a theme
  can't use are ignored and listed there; the rest still applies. The
  window honors the OS "reduce motion" setting.
- The `ECA_DESKTOP_DATA_DIR` env var keeps the app's data (preferences,
  workspaces, managed server) in another folder than `~/.eca-desktop`.
- Show how fast the model generated each turn under its answer, e.g.
  `412 output tokens · 87 tok/s`: its output tokens over the time its
  responses took, so short ones like tool calls barely sway it. Once
  it shows, the subheader no longer tells the speed of the last
  response, until the next turn starts. On servers supporting it
  (ECA 0.175.1+), via eca-webview bump.
- Voice dictation: the mic next to Send records your prompt and the
  chat model's provider transcribes it into the prompt, unsent, to
  review first. Click to record and again to transcribe, or hold it
  while you speak; Esc discards. Shown for models whose provider
  transcribes with your login or key (ECA 0.176.0+), via eca-webview
  bump. macOS asks once for the microphone; Flatpak gets PulseAudio.
- The chat shows images: the one the agent looked at with `view_image`
  right after its tool call, images MCP tools return and generated
  ones, in subagents too, and the screenshots you pasted when a chat
  is opened again. They start compact (at most 300px tall) under a
  header telling their format, size and weight; click one (or Enter)
  to expand it to the chat's width and back, zoom it with − / + (or
  the keys), and save it with the save button (S), which asks where,
  starting in Downloads, then in the last folder used. Via eca-webview
  bump; they used to be dropped.
- Copy buttons on answers and code blocks: hover an answer for Copy;
  code blocks get a header with their language and a Copy button. Code
  highlighting follows the theme, so light themes get a light code
  block (it was always dark). Via eca-webview bump.
- A turn that fails shows an error card instead of a line of amber
  text: what happened (rate limited, network, authentication, context
  too long…), Retry, View logs, and "Compact the chat" when the
  conversation outgrew the model. Retry sends the failed prompt again
  after taking the failed attempt out of the conversation (files stay as
  they are), so the model doesn't get the prompt twice. Via eca-webview
  bump.
- What the ECA server asks to show now shows: a config that doesn't
  parse, an unknown config key, a module that failed to load or an API
  warning pop up as a toast naming the workspace, with View logs; they
  used to be dropped. Those that come while the window is still loading
  wait for it.
- Answers that used web search list the pages they used as numbered
  chips under the answer (they open in the browser), and in exported
  Markdown. Via eca-webview bump; they used to be dropped.
- Flags have a name: adding one asks what to call it (Esc cancels), so
  checkpoints can be told apart. Via eca-webview bump.
- Prompt actions: hover a prompt (or Tab to it) for Copy, Edit, Fork,
  Rollback ▾ and Add flag. Rollback rolls back to before the prompt:
  the conversation and files, the conversation only, or the files only.
  It asks first, listing the files that go back with their +/− lines,
  warning that what the agent's commands changed stays (only edits made
  through ECA's file tools come back) and offering to fork instead. A
  rolled-back conversation puts the prompt back in the composer. Via
  eca-webview bump.
- Edit a prompt in place: Send (Ctrl/⌘+Enter) replaces it and
  everything after it, leaving the files as they are unless "Also
  restore N files changed since" is ticked; Esc cancels. Via
  eca-webview bump.
- Fork from any prompt: a copy of the chat up to that prompt appears in
  the sidebar while you stay in this chat. Via eca-webview bump.
- Each turn that edited files ends with "Edited N files +a −d ·
  Review": Review opens the side panel's Changes on that turn only
  ("Whole chat" goes back). Via eca-webview bump.
- Ask aside: the composer's "Ask aside" asks a side question about the
  chat, answered in the side panel's new Aside tab, even while the chat
  is working, and kept out of the chat's history. Follow-ups continue
  it, a command or edit it wants to run gets approved or rejected right
  there (the tab and the composer's button show it waits), and "Open as
  a chat" makes it a chat of its own in the sidebar. Until then side
  questions stay out of the sidebar, as do the inline prompts of ECA's
  editor plugins. On ECA 0.157.0+, via eca-webview bump.
- Steer or queue while ECA works: Enter steers (ECA reads it at its
  next step) and Ctrl/⌘+Enter queues a prompt for when it finishes, or
  the other way round (Settings › General › "While ECA works, Enter").
  A tray above the composer shows what waits: the steer (Edit takes it
  back, ✕ drops it) and the numbered queue, whose prompts can be edited
  in place, reordered (drag them, or Alt+↑/↓), sent now or removed.
  Queued prompts keep the contexts, agent and model they were queued
  with. While ECA works the composer keeps Stop next to its send
  button, which says Steer or Queue and whose ▾ also has "Stop and
  send". Via eca-webview bump.
- "+ Add context" menu: search the workspace, add files or a folder
  from your computer (outside the workspace too) or a web page. Files
  and folders dropped on the composer become contexts, images dropped
  or pasted (several at once) attach with a thumbnail, and a long paste
  (over 40 lines or 4,000 characters) becomes a "Pasted text · N lines"
  attachment you can look at or paste inline instead, so the prompt
  stays readable. Via eca-webview bump.
- "Plan ready": a turn of the plan agent that went well ends with a
  card to carry the plan out. "Implement with code" switches the chat
  to the code agent and sends "Implement the plan above.", "Edit first"
  puts that in the composer to add to it, "Keep planning" dismisses it.
  Via eca-webview bump.
- "/ Commands" in the composer lists the commands without typing "/".
  A draft waits meanwhile: it comes back when the list closes without a
  pick, and goes to the prompt history (↑) when a command replaced it.
  Via eca-webview bump.
- Long chats open at their newest 50 messages, and older ones load as
  you scroll up (a "Load earlier messages" button too), without moving
  what you're reading, down to "Start of the chat". Rolling back and
  adding a flag change the chat in place instead of reloading all of
  it, and forks open at their newest messages too. Find says when it
  only searched the loaded part of a chat; "Search all" loads the rest,
  then takes you to the match. On ECA 0.166.0+ (the paging alone from
  0.142.0); older servers keep sending chats whole. Via eca-webview
  bump.
- Paths in answers are links: a file of the workspace named in an
  answer (`src/app.ts`, `src/app.ts:42`, or a Markdown link) shows a
  peek of it on hover, opens in the side panel's new File tab at that
  line on click, and in your editor with Ctrl/⌘+click. "Open in"
  choices: the system's default app (the default), VS Code, Cursor, Zed
  or a command of your own (Settings › General › Files), reveal in the
  folder and copy the path. Paths outside the workspace aren't opened,
  and say so. Tool rows tell what they did with the workspace-relative
  path ("Edited src/server.ts"; a click previews it at the first
  change), with their +/− lines, time and status lined up. Via
  eca-webview bump.
- Keyboard and screen readers: keyboard focus always shows; F6 /
  Shift+F6 move between the sidebar, the messages, the composer and the
  side panel; the sidebar's workspaces and chats are walked with the
  arrows (Enter opens, →/← fold, Shift+F10 their menu); Ctrl/⌘+↑ from
  the composer goes to the last message, then ↑/↓, Home/End, Enter (a
  card opens, a prompt shows its actions) and Esc back. Cards open with
  their chevron's button, context chips are buttons (Delete removes
  them), and the inline Retry, Logs and Wake now links are buttons.
  Screen readers hear a turn start, its answer's first sentence, an
  approval or a failure as they happen, and each notification, but not
  every streamed word. Settings › Appearance › Motion (System, Reduce,
  Full) turns animations down; the shortcuts sheet lists the new keys.
  Via eca-webview bump.
- Settings › Server › Send process ID: turn it off to run the server in
  a sandbox that hides or remaps the host's processes (Docker, Podman),
  with a custom server binary wrapping it. The server, which watches
  the app's process to exit with it, used to stop right after starting
  there. Like `eca-send-process-id` in eca-emacs and `eca.sendProcessId`
  in eca-vscode. Partly via eca-webview bump.
- Right-click menu to copy text: Copy on selected text (chat answers,
  logs, …), Undo/Redo/Cut/Copy/Paste/Select All in text fields (chat
  prompt, Settings, login dialogs) and Copy Link on web links.
  Right-clicking used to do nothing, leaving only the keyboard or the
  Edit menu to copy.
- Show what each turn used under its answer, e.g.
  `claude-sonnet-4-5 · 9.8s · 412 output tokens · $0.03`: its model,
  how long it took, the tokens the model generated and its cost, also
  in reopened chats, on servers supporting it, via eca-webview bump.
- Roll a chat back to a flag from its line, as for user messages: the
  flag stays and only what came after it goes, on servers supporting
  it, via eca-webview bump.
- Windows support (x64) as a single portable `eca-win-x64.exe`: no
  installer, no admin rights, nothing to set up — download and
  double-click. It is unsigned (SmartScreen: "More info → Run anyway"),
  unpacks itself to a fresh temp dir on every launch behind a splash
  screen (so launching it twice can't break the running copy) and
  cleans up on exit. Since electron-updater can't update a portable
  exe, it checks GitHub for a newer release on startup and offers to
  open the download page instead.
- CI builds the Windows portable exe on every push and PR, smoke-tests
  it on a Windows runner (launch → window → close → clean exit) and
  uploads it as a workflow artifact.
- Pasted images in the chat prompt now render as a removable thumbnail
  chip in the contexts bar and are detached automatically once the
  prompt is sent (one-shot, unlike sticky @-added contexts), via
  eca-webview bump.
- Inline "+ Add MCP server" form and per-row remove button (with two-step
  inline confirmation) on the Settings → MCPs tab. Wired
  `mcp/addServer`, `mcp/removeServer` requests and the `tool/serverRemoved`
  notification end-to-end through the Electron main bridge.
- Forward `chat/list` and `chat/open` requests from the embedded webview
  through to the eca server, so the webview's resume-chat picker can list
  and open persisted chats alongside the existing native sidebar.
- macOS/Linux: resolve the user's login+interactive shell env (PATH,
  HOMEBREW_PREFIX, NVM_DIR, FNM_DIR, PNPM_HOME, …) before spawning the
  ECA server, so binaries the user installed via brew/asdf/nvm/etc. are
  visible to the server and any MCP subprocesses it spawns — fixing the
  long-standing "GUI app launched from Finder/launchctl can't find my
  tools" issue. Cached singleton, 10s timeout (clamped 1–120s,
  configurable via `shellEnvResolutionTimeoutMs`), skipped on Windows or
  when launched from a terminal. Sets `ECA_RESOLVING_ENVIRONMENT=1` on
  the spawned shell so users can guard slow dotfile blocks (tmux
  auto-attach, ssh-agent, …). Opt-out via the `resolveShellEnv` pref or
  the `ECA_SKIP_SHELL_ENV=1` env var.
- Retry transient failures on the GitHub releases API and
  `sha256sums.txt` fetches with exponential backoff (1s/2s/4s, up to 4
  attempts). Previously a single network blip would silently skip
  SHA-256 verification or force the cached-binary fallback.

### Changed
- "Sessions" are now workspaces, and the full-window welcome screen
  gave way to an empty state next to the sidebar, which always stays
  visible: open a folder, drop one, or pick a recent one.
- The separate Preferences window is gone: theme, server binary and
  shell environment live in the in-app Settings (Ctrl/⌘+,), which no
  longer needs a running server for app preferences.
- Ctrl/⌘+W no longer deletes the current chat (#9): deleting goes
  through the chat menu, with undo or a confirmation.
- Rolling back to a prompt asks first and lets you choose what goes
  back (see Prompt actions): one click on the prompt's rollback icon
  used to revert the conversation and the files at once. Via
  eca-webview bump.
- A stopped or failed turn no longer hands over to the queued prompts:
  the queue pauses, saying nothing is sent until you say so, until Send
  next, a prompt's own Send, or Clear. The next prompt used to go out
  right after the stop or the error. Via eca-webview bump.
- Ctrl+Tab and Ctrl/⌘+1–9 follow the order chats appear in the
  sidebar; Toggle Sidebar (Ctrl/⌘+B) opens a drawer on narrow windows.
  "Toggle Inner Sidebar" and "Open Settings Page" are gone from the menu.
- A stopped workspace server no longer clears the chats in the window:
  sleeping workspaces keep their transcripts, via eca-webview bump.
- Windows releases ship the portable exe instead of the NSIS installer
  previously attached to releases; existing NSIS installs no longer
  receive updates, switch to the portable `.exe`.
- macOS builds are temporarily signed but not notarized: notarization
  fails while the Apple developer account is blocked, which had kept
  every release since v0.11.0 stuck as a draft. A freshly downloaded
  copy needs a one-time "Open Anyway" in System Settings → Privacy &
  Security; in-place auto-updates are unaffected. The release job now
  verifies the macOS code signature before a release can go out.

### Fixed
- Settings › Models & providers no longer takes the whole Settings page
  down when a provider comes without models, login state or quota; a
  section that still breaks says so in its place, with Try again, Copy
  details and Logs, the rest of Settings working. Via eca-webview bump.
- A pasted image over 20 MB says it wasn't attached; it used to vanish
  after the chat waited 30 seconds for it. Via eca-webview bump.
- Messages that don't fit while a workspace's server starts (over 50)
  are told in a notice instead of being dropped silently.
- The side panel's tabs fit a narrow panel, its default 380px width
  included: with a changes count, the task progress and the context use
  showing, the Context tab got cut off. A narrow panel now leaves out
  the context % (the top bar's usage shows it), then the counts of the
  tabs not shown; what waits for an approval always shows, the other
  counts giving way to it. Via eca-webview bump.
- ⌘+Enter queues a prompt on macOS too: only Ctrl+Enter did, ⌘+Enter
  steered. Via eca-webview bump.
- Clicking Stop, the send button or a composer pill while typing
  sometimes did nothing: the prompt losing focus redrew the button's
  icon between the press and the release, so the click got lost. Via
  eca-webview bump.
- Keys stay with what's open: picking a command from the "/" list with
  Enter no longer sends or steers it right away (via eca-webview bump),
  and in a menu opened from the composer (agent, model, the send ▾) Esc
  no longer also stops ECA, nor Enter also sends the draft.
- All the images pasted at once attach (only the first did), and two
  requests to the app made in the same millisecond, like those two
  images, no longer get the same answer. Partly via eca-webview bump.
- Clear messages (Ctrl/Cmd+Shift+K, the palette, the chat menu) clears
  the chat on the server too, after asking: it only emptied the screen,
  so the agent kept the whole conversation (and the tool calls you
  approved with "remember") and reopening the chat brought the messages
  back.
- Copy buttons work (#20): Settings › Config file › Copy path, a
  message's Copy and the error page's Copy Error did nothing, because
  the window refused every clipboard write.
- The Tasks bar shows all the tasks (#21): the open list stopped after
  about ten. It now drops over the chat instead of pushing it down, and
  closes with Esc or a click elsewhere. Via eca-webview bump.
- A chat with tasks no longer stacks copies of its Tasks bar, one more
  each time the chat re-rendered (every key typed in the prompt, every
  streamed batch), via eca-webview bump: the chat outline and the Tasks
  bar shared a React key, so React left a stale copy behind on every
  render. Broken since 0.17.0.
- Reloading the window (View › Reload) no longer shows the open chats
  twice: their transcripts were replayed both when the page loaded and
  when the chat view was ready (three times in dev). Chats of the other
  workspaces also keep their content after a reload, where they could
  come back empty.
- The active chat no longer jumps back to the welcome screen (#22): the
  welcome takeover is gone and workspaces stay in the sidebar.
- Long prompts no longer push the chat out of the window (#10, #19).
- Approval prompts use the chat's full width and show what will change
  (#23).
- When a server stops or crashes mid-turn, its pending approvals are
  rejected and running turns end, instead of spinning forever.
- Chats started with a command (e.g. `/costs`) no longer stay "running"
  in the sidebar, and chats without a known date no longer claim they
  were updated "now".
- With several workspaces open, the background jobs of one showed up in
  another's chat; the jobs indicator now follows the open workspace.
- A corrupt preferences or workspaces file was silently replaced by
  defaults on the next save; it's now kept aside as
  `<file>.corrupt-<time>`, and settings read from disk are validated like
  the ones changed in the app.
- Quitting again while ECA was shutting down (e.g. a second Ctrl/⌘+Q)
  skipped stopping the ECA servers, which could leave them running.
- Provider login failures were invisible: a failed `providers/*` request
  left Settings → Providers spinning for 30 s, then silently gave up. The
  server's reason (e.g. it can't listen for the OAuth callback because the
  port is taken or, on Windows, reserved) now shows on the provider card
  right away, via eca-webview bump.
- Image paste looked unsupported: the prompt contexts bar was hidden on
  desktop, so pasted images and @-added contexts were attached invisibly.
  The bar (with the `@ Add context` picker) is now visible; the stray
  `cursor (:undefined:undefined)` chip that motivated hiding it is gone
  (eca-webview now skips cursor chips without a live cursor).
- Stop button unresponsive while tokens stream fast, via eca-webview bump
  (editor-code-assistant/eca-webview#18): stable message props and
  memoized, deferred markdown rendering stop the chat from re-parsing
  every message per streamed batch. Also picks up the per-chat model
  selection fix (editor-code-assistant/eca-webview#19).
- Chat UI bugs via eca-webview bump (editor-code-assistant/eca-webview#20):
  duplicate flags on a message, Thinking stuck after stop, selectable
  card headers, expand animation overshoot, rollback flicker. Rollback
  now refills the prompt input, user messages have a copy button in an
  actions row below the card, and the pending steering message can be
  removed or edited (routed via new `chat/promptSteerRemove`).
- Handle `editor/readInput` from the webview with a native modal input
  dialog (text/secret input or method pick list), fixing provider login
  on Settings → Providers which previously logged
  "[Router] Unhandled message type: editor/readInput" and hung.
- Queue webview messages that arrive while the ECA server is still
  starting and replay them once it reaches Running, instead of dropping
  them ("Server not ready, dropping message: providers/list") and
  leaving request/response UIs (e.g. the Providers tab) hanging on the
  30s webview timeout.
- Stop button now takes effect promptly during fast streaming (#11).
  Streamed `chat/contentReceived` events are coalesced in the main process
  and delivered as `chat/batchContentReceived` batches (~30/s), so the
  webview no longer renders once per token and user input isn't queued
  behind the stream.
- Chat-scoped messages (`chat/promptStop`, tool approve/reject, steer, …)
  are now routed to the session that owns the chat instead of the active
  one, so stopping a chat generating in a background workspace works.
- ECA server no longer self-destructs into "exited with code null" restart
  storms: a stale start attempt could kill the process of the start that
  superseded it, and one crash could spawn parallel restart loops. Start
  attempts now own their resources via a generation token, failure signals
  coalesce into a single restart timer, and exit logs include the signal.
- Server updates no longer extract the new binary over the live one while
  sessions are still executing it (macOS SIGKILLs a running process whose
  executable is rewritten). Downloads stage in a temp dir and install via
  atomic rename, single-flighted across sessions.
- Ctrl+R / window reload no longer leaves the chat input with empty
  model, agent, and variant selectors. The session config cache was
  being overwritten by per-chat scoped `config/updated` notifications
  (emitted at the end of every `chat/open`) which carry only
  `selectModel` / `selectTrust` — not the `models` / `agents` /
  `variants` arrays the selectors need. After the first chat
  selection the cumulative global config was lost, so on reload the
  `webview/ready` handshake had a stripped-down payload to replay.
  Per-chat updates now go to a separate per-chat cache; global
  updates merge (rather than overwrite) into the cumulative cache;
  both are replayed when the webview comes back.
- Closing the last session now returns to the welcome splash instead of
  leaving an empty sidebar. A stale fade-out timer from a mid-`removeSession`
  status update was firing after the welcome had been restored and undoing it.
- Clicking a chat in the native sidebar no longer throws a TypeError in the
  embedded webview. The host-driven `chat/selectChat` event was setting
  `selectedChat` to a chatId that did not yet exist in the webview's redux
  store (the server's `chat/opened` cascade arrives strictly after the
  selection event), causing `ChatContexts` to deref undefined. Fixed by
  having the webview's `selectChat` reducer mint an empty placeholder slot.
- Chat-resume picker is now readable on Light themes. The previous palette
  used `--eca-tooltip-bg` and `--eca-base-hover`, both of which the
  codebase has documented as producing dark-popup-on-light-IDE surfaces.

### Security
- Pin vulnerable transitive deps via npm `overrides`: `axios` to
  `^1.15.2` (prototype-pollution, header/CRLF injection, SSRF,
  XSRF token leak, null-byte injection), `@xmldom/xmldom` to
  `^0.8.13` (XML node injection), and `ip-address` to `^10.1.1`
  (XSS in `Address6` HTML helpers). Closes all 12 Dependabot
  alerts.
- Bump `electron` 33 -> 41 (closes 18 runtime advisories: ASAR
  integrity bypass, AppleScript injection, multiple UAFs, IPC
  spoofing, iframe permission origin confusion, header injection,
  and more) and `electron-builder` 25 -> 26 (closes 10 dev-time
  advisories in tar/node-gyp/cacache/@electron/rebuild). `npm audit`
  now reports 0 vulnerabilities. Note: packaging now requires
  Node >= 22 because of `@electron/rebuild@4`.

## [0.6.3]

### Fixed

- Chat trust indicator stays in sync with the server's persisted per-chat trust
  state on resume by bumping `eca-webview` to honor `selectTrust` on
  `config/updated` (eca #426).

## [0.6.0]

### Added

- Sidebar now auto-populates with the workspace's prior chats on app launch,
  using the new ECA `chat/list` protocol request. Clicking a previously-persisted
  chat transparently hydrates it via `chat/open`, so reopening the app no longer
  requires a manual `/resume`.
- **Security hardening**:
  - `sandbox: true` on every `BrowserWindow` (main + preferences), with explicit
    `webSecurity: true` asserted.
  - Content-Security-Policy now injected as an HTTP header via
    `session.webRequest.onHeadersReceived`, not just a `<meta>` tag — applies
    to dev-mode URLs too.
  - `'unsafe-inline'` removed from `script-src`; inline bootstrap scripts
    extracted to dedicated `index-bootstrap.ts` / `preferences-bootstrap.ts`
    bundles.
  - URL allowlist (`http:`, `https:`, `mailto:` only) around
    `shell.openExternal` calls, with credential-stripping via a new
    `security/url-allowlist.ts` utility.
  - Workspace path-scope guard around `shell.openPath` and `openFile` editor
    actions, via a new `security/path-scope.ts` utility (defeats symlink
    escapes with `fs.realpathSync`).
  - `will-navigate` + `setPermissionRequestHandler` handlers added — all
    off-origin navigations denied, all permission requests denied by default.
  - Supply-chain integrity: downloaded ECA server binaries are verified
    against the release's `sha256sums.txt` before extraction; HTTP status
    codes are now checked and partial files cleaned up on failure.
  - Size caps on `writeGlobalConfig` (1 MB) and `saveClipboardImage` (20 MB).
  - IPC trusted-sender check on the main `webview-message` channel.
  - Preload `send` passthrough now validates `message.type` is a string.
  - macOS entitlements tightened: removed `disable-library-validation`,
    `allow-unsigned-executable-memory`, `allow-dyld-environment-variables`.
- **Server lifecycle hardening**:
  - `initialize` JSON-RPC request now has a 30s hard timeout; a hung server
    no longer locks the UI in `Starting` indefinitely.
  - `stop()` escalates SIGTERM → SIGKILL after a 3s grace period so wedged
    servers can't block app quit.
  - Auto-restart on unexpected crash, up to 3 attempts with exponential
    backoff (1s / 2s / 4s); gives up cleanly after exhausting retries.
  - `before-quit` now properly `preventDefault()`s, awaits every session's
    graceful stop, then `app.exit(0)` — no more zombie `eca` child processes.
  - `SessionManager.removeSession` is now async and awaits the underlying
    server stop; session-scoped caches (MCP, providers, config) are evicted
    via a `session-removed` event listener.
  - `downloadFile` now retries 3 times with exponential backoff on transient
    failures (previously: 1 retry).
  - Workspace URIs decoded with `fileURLToPath` instead of `new URL(...).pathname`,
    fixing paths with spaces / unicode.
  - Dev-mode `fs.watch({ recursive: true })` replaced with a tree-walking
    non-recursive watcher — reliable on Linux (previously broken).
  - New version-compatibility check: logs a warning when the connected ECA
    server is older than the declared `MIN_SERVER_VERSION`.
- **Menu & CLI**:
  - Fixed a duplicate `CmdOrCtrl+B` accelerator collision in the View menu.
  - `toggleDevTools` now hidden from packaged (production) builds; shown
    automatically in `npm run dev`.
  - Dev-mode detection unified on `!app.isPackaged` (canonical Electron
    idiom) instead of `process.env.NODE_ENV`.
- **Testing**:
  - Added TypeScript typechecking to CI (`tsc --noEmit`) as a required step.
  - Added 8 new unit test files covering `security/url-allowlist`,
    `security/path-scope`, `menu` (with accelerator-uniqueness regression
    guard), `updater`, `server`, `session-manager`, `router`, `bridge`.
    Total test count: 201 passing.
  - Scaffolded a Playwright-based Electron smoke test
    (`tests/e2e/smoke.spec.ts`) — `@playwright/test` must be installed
    manually before running.
  - Added coverage thresholds to `vitest.config.ts`.

### Changed

- `constants.ts`: `DOWNLOAD_MAX_RETRIES` raised from 1 → 3 and paired with
  exponential backoff. New server-lifecycle constants:
  `SERVER_INIT_TIMEOUT_MS`, `SERVER_STOP_GRACE_MS`,
  `SERVER_RESTART_MAX_ATTEMPTS`, `SERVER_RESTART_BASE_DELAY_MS`,
  `MIN_SERVER_VERSION`.
- `IpcMessageType` now includes `logs/snapshot | logs/clear | logs/openFolder`
  (previously handled by string comparison that bypassed the type system).
- `editor/openFile` router handler now passes active workspace roots into
  the path-scope guard.

### Fixed

- First-run download with a transient 4xx/5xx response used to silently
  write the HTML error body to disk and produce a cryptic `extract-zip`
  failure; the downloader now validates status codes and cleans up tainted
  artifacts before retrying.
- Dev-mode live-reload on Linux, which was silently broken by
  `fs.watch({ recursive: true })` throwing `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`.
- Workspace folder picker handed percent-encoded paths to the server when
  the path contained spaces or unicode.

### Security

- Multiple hardening measures listed under *Added* above. Audit-driven
  response to pre-launch code review; no known exploitable issues
  addressed — defense in depth for a soon-to-be-public desktop app.

## [0.3.0] - 2026-04-16

### Added

- Smooth hero → chat transition: the prompt card now glides from the
  centered empty-state position to the bottom with a spring animation
  (framer-motion `layout="position"`) instead of snapping.
- Welcome message fades out gracefully as the first message arrives.

### Changed

- Progress bar ("Generating…") is now rendered inside the prompt card
  as an inline row that expands/collapses smoothly, instead of being a
  separate sibling card above the prompt. This eliminates the animation
  desync that was visible in big/hero modes and simplifies the CSS.
- Consolidated all prompt area styling (including the hero variant) in
  the webview component; removed the now-redundant big-mode
  `.progress-area` rules and `:has(+ ...)` sibling selectors from the
  theme.

## [0.1.0] - 2025-01-01

### Added

- Initial release of ECA Desktop
- Electron-based desktop client with native ECA server integration
- Multi-session support with workspace-aware server instances
- JSON-RPC communication over stdio with the ECA server
- Auto-download and lifecycle management of the ECA server binary
- Shared `eca-webview` React SPA for the chat interface
- Sidebar with chat list, session management, and new chat creation
- Auto-update support via `electron-updater` and GitHub Releases
- macOS support (Intel & Apple Silicon) with hardened runtime
- Linux support (x64 & arm64) as AppImage and .deb
- NixOS development support via `shell.nix`
- Secure renderer with `contextIsolation` and no `nodeIntegration`

[Unreleased]: https://github.com/editor-code-assistant/eca-desktop/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/editor-code-assistant/eca-desktop/releases/tag/v0.6.0
[0.3.0]: https://github.com/editor-code-assistant/eca-desktop/releases/tag/v0.3.0
[0.1.0]: https://github.com/editor-code-assistant/eca-desktop/releases/tag/v0.1.0
