# Desktop: Electron client for private deployments

The Electron main process hosts the desktop modules: it loads the
remote Web SPA, enrolls the computer and runs the Go Local Computer daemon
(`apps/computer/local-daemon`) as its child, which connects to the Runner
Gateway and runs Agents. The daemon exits with the app.

## Common Commands

- `pnpm --filter @linger/desktop test`: unit tests (no Electron binary needed).
- `pnpm --filter @linger/desktop typecheck`: typecheck the app.
- `pnpm --filter @linger/desktop build`: bundle `dist/` with esbuild and
  build the Go daemon for this machine into `dist/computer/<platform>-<arch>/`
  (needs Go). `LINGER_DESKTOP_DAEMON_TARGETS=darwin-arm64,darwin-x64` (or
  `win32-x64`) builds the targets a package needs;
  `node scripts/build-daemon.mjs --all` builds every shipped target.
- `pnpm --filter @linger/desktop electron:install`: download the Electron
  binary; pnpm does not run its install script. Set `ELECTRON_MIRROR` when the
  default host is unreachable.
- `pnpm --filter @linger/desktop start`: build and run from source.
- `pnpm --filter @linger/desktop dev -- [options]`: watch desktop main/preload,
  installer, `teamhub-cli`, and Go daemon sources, rebuild incrementally, and
  auto-restart Electron in an isolated `.linger-runtime/desktop-dev/<profile>`
  directory (`--server http://127.0.0.1:3000` for Web HMR, `--quick-install`
  for local checkout installation, `--localmodels <llm-inference-lab-dir>` for
  live Python edits without restarts, `--debug simulate|tiny`, `--reset`,
  `--skip-daemon`, `--no-watch`, `--dry-run`).
- `python3 packaging/mac/package.py [--arch arm64|x64]`: build
  `out/Linger-<version>-<arch>.dmg` for Apple silicon and Intel on Linux
  after `node build.mjs` with the darwin daemon targets. The daemon is signed
  with the app. Needs the `dmgtool` image from
  `packaging/mac/Dockerfile` and `rcodesign` (ad-hoc signature). Add
  `--developer-id P12 --developer-id-password FILE` for a Developer ID
  signature with the hardened runtime, and `--notary-key JSON` to notarize and
  staple `Linger.app` (`Contents/CodeResources`) before building the DMG, then
  sign, notarize, and staple the DMG in a second Apple submission (with
  `--update-archive`, `.app.tar.gz` creation overlaps DMG packaging); see the
  script's docstring. Notarizing needs the bundled macOS
  archives Developer ID signed first: the Sign macOS native archives workflow
  runs `packaging/mac/sign_native_archives.py` with the release secrets (see
  [Bundled archives](../../docs/desktop-release.md#bundled-archives)).
- `python3 packaging/win/package.py`: build
  `out/Linger-<version>-x64-setup.exe` (per-user NSIS installer) and
  `out/Linger-<version>-x64.zip` on Linux after `node build.mjs` with the
  `win32-x64` daemon target. Interactive runs show a 1-step confirmation
  `MUI_PAGE_WELCOME` page (auto-detecting fresh install, upgrade including
  legacy `Simplex`, and same-version reinstall; showing read-only `$INSTDIR`,
  Install/Update/Reinstall primary verbs, 24-bit Linger sidebar/header bitmaps
  with `AspectFitHeight` scaling, and English / `src/i18n/locales/win-installer-zh-CN.nsh`
  bilingual `LangString`s), which `SkipWhenUpdating` skips on `/update /relaunch`
  and NSIS skips on `/S`. Needs the
  `wintool` image from `packaging/win/Dockerfile`. Neither is
  Authenticode-signed. Installed Windows builds prefer the signed
  `win32-x64-archive` portable zip for background pre-staged self-updates (via
  `apply-windows-update`) and fall back to running the `win32-x64` setup
  program with `/update /relaunch` (a progress page only; Retry/Cancel prompts
  stay visible); a standalone portable folder only links to the release page.
- `python3 packaging/linux/package.py`: build
  `out/Linger-<version>-linux-x64.tar.gz` (one folder with the `linger`
  executable) after `node build.mjs` with the `linux-x64` daemon target.

## Structure

- Connector OAuth opens in the system browser. The desktop prepares an
  expiring, one-time IPv4 loopback callback before TeamHub creates the link.
  The callback restores the originating window and forwards the return to its
  signed-in SPA, which requests TeamHub verification.

- The Web link preview panel shows other sites in native views
  (`src/main/preview-views.ts`, `preview.view` in the preload API). Each is a
  `WebContentsView` the page asks for by id (at most eight) and lays over its
  panel; a top-level page ignores framing rules (`X-Frame-Options`, CSP
  `frame-ancestors`), so every site shows. Previews share the persistent
  `persist:linger-preview` session, apart from the app's session with the
  Linger server: sign-ins made there last across restarts, and sites get no
  permissions beyond clipboard writes. They keep Electron's user agent, so
  sites that refuse embedded browsers, such as Google sign-in, need the
  system browser. Only the Linger page's main frame may drive the views. It
  learns each view's address and history after every navigation, never its
  content. A view loads only http and https; links asking for a new tab load
  in place, and only script popups (sign-in windows) open a window: at most
  two per view, titled with their site and closed with the view. A crashed
  view reloads once. While a layer of the page (a portal beside the app
  root, an open dialog or popover, or an element hit-tested over the panel)
  covers the panel, or the panel is inert or being resized, the page hides
  the view and the panel shows empty. The window closes every view when its
  page navigates, crashes or its window closes.
- Web builds without native previews still frame sites. The window drops
  framing refusals for frames of the app, except the panel's frame, named
  `linger-url-preview:<id>`. When that frame's final response refuses
  framing, the window sends `preview.frame-refused`, and the panel offers
  the system browser instead.

- `src/main/modules.ts`: `Module` interface, typed bus and the host that starts
  modules in dependency layers and stops them in reverse.
- `src/main/*.ts`: one file per module (Enrollment, WorkspaceGrants,
  ComputerDaemon, Status, PowerGuard, WindowManager, Tray, IMessage,
  DesktopIpc). `status.ts`, `tray-menu.ts` and `tray-icon.ts` hold the pure
  status summary, tray menu and tray icons, drawn from the logo PNGs in
  `resources/tray/` with a status badge.
- `src/main/config.ts`: the desktop settings, `<userData>/config.json`. A
  leading UTF-8 byte order mark (Windows PowerShell writes one) is skipped.
  Only a missing file means a new computer: one that exists but cannot be
  read, is not JSON or has the wrong shape stops the start before any module
  runs (setup shows only while `computerId` is unset). The app logs
  `desktop.config_unreadable` with the file and reason and shows a dialog
  naming them, with Try Again (reads it again), Show File and Quit; the file
  is never written over.
- `src/main/local-server.ts`: LocalServer, the setup page's install
  path. Install preflight rejects a previously refused location, checks
  location writability, and on Windows checks both the install home and the
  Computer daemon directory (`<userData>/computer`) non-destructively via
  `windowsPrivateLocation` before migrating settings, pruning unused source
  folders, fetching Node or unpacking, so private-path validation failures
  (such as symlink/junction ancestors or foreign target ownership) fail
  immediately with the offending ancestor path or SID instead of after
  enrollment. A rejected selection blocks install until the user chooses a
  valid folder or resets to the default. Setup reuses the pinned Node.js
  binary shipped with Computer
  tools (`resources/runtime/bin/node(.exe)` via `bundledNodePath`, copied and
  SHA-256 verified into `<home>/desktop/node/v<version>/`, falling back to
  legacy bundled manifests or downloading in the download region's order,
  `scripts/installs/README.md`) and unpacks the linger source package
  into the install location (the default home, or a folder picked in
  setup, which shows the location only when the default one has a problem
  or too little free space). The selected folder's disk must have enough
  room for the services (`LOCATION_FREE_BYTES`) plus the local model when it
  is the source (the model picked in setup, priced by its check, else the
  kit's pick): `freeDiskBytes` performs a read-only `statfs`
  pre-check (refreshed when opening Setup, picking or resetting a folder,
  rechecking, or refocusing Setup) so the setup page warns by plan, and
  `checkLocation` enforces write access and free space on all platforms
  before unpacking. Windows also validates private access when a folder is
  picked. Tar runs inside the target with relative paths, falling back to
  the pure-Node extractor when `tar.exe` is missing with `ENOENT` on stripped
  Windows images or when the archive path is non-ASCII (which `tar.exe`
  reads in the ANSI code page). The
  finished folder is moved into place with `renameRetrying`, which waits out
  Windows' short-lived locks on new files, and starts the bundled
  `dist/installer/installer.js` headless (`--no-open`), which runs every
  service natively. It drives the installer's local API itself (`InstallerApi`):
  the session from `installer/launch.html`, one job for instance `desktop`
  with the chosen AI runtime and local models, then the job's progress, which
  the setup page shows as one progress bar with one short line that changes
  with the step (a download, such as the local model's, folds into the same
  line with its bytes); there is no checklist and no timings. The page's
  animated element is Linger's mark, the wedge and dot of
  `apps/web/public/favicon.svg` embedded verbatim. While installing it is a
  pale outline that an ink trace draws around as the bar fills (the trace
  follows the bar's value), with the dot's ring pulsing; a failure greys it
  with the trace stopped. When the job completes the bar fills, folds up
  into the mark, the mark fills with ink, its dot pops with one ripple and
  its check draws, and "Linger is ready" and Open Linger rise in while the
  agent cards settle (about 1.5 s, no confetti). Every motion moves only
  transform and opacity, except the trace's `stroke-dashoffset`; with
  `prefers-reduced-motion` nothing flies, bounces, pulses or draws, and parts
  fade in briefly instead. Each Install
  is a new attempt: its timers and bar start over, and the bar never moves
  back within one. A failure shows the full error message with Back to choices
  (returning to step 1 to pick another source or adjust settings) and Report
  issue: Send Diagnostics' consent flow when a receiver is set up, else Save
  Diagnostics to Downloads. There is no
  installer window. When the job waits for the runtime sign-in (its
  `runtime` stage `waiting_user`, or `RUNTIME_AUTH_REQUIRED`), it asks the
  installer (`GET /api/runtime-login`) whether the runtime is signed in
  after all; only when it is not does a "Sign in to <Runtime>" step show,
  with a dialog. Authorize starts the runtime's own login through the
  installer (`POST /api/runtime-login`). On macOS and Windows the runtime
  opens the browser on its localhost callback page itself. On Linux Desktop
  asks for Codex's `method: "browser"` login, which keeps the CLI from
  opening a browser, and opens the link itself through `xdg-open`, waiting
  for its result (`open-url.ts`), because Electron's `shell.openExternal`
  never reports failure there; when no browser opens the dialog says so.
  "Use a code on another device" restarts Codex with `method: "device"` on
  any platform, and Desktop opens that device page too. While a login runs
  the dialog shows its link with Open in browser and Copy link, and a
  Codex device code with Copy code; it checks every few seconds, closes
  once signed in and brings the window forward. A failed login's `reason`
  (`unavailable`, `timed_out`, `ended`) picks its message. Claude Code's
  paste-code form sits behind "Having trouble?"; Cancel stops the login
  (`DELETE /api/runtime-login`); the
  dialog also offers installing another runtime instead (a new job with
  that `setupChoice`). No sign-in secret passes through the page. The
  dialog also offers BYOK, with the same form as the BYOK source's
  (`byokFields` in `setup.html`): a base URL used verbatim, an optional path
  (default `/v1`) and endpoint (default the runtime's own), key and model.
  Its refresh button and Test run the installer headless
  (`--list-byok-models`, `--check-byok`, the endpoint and key on stdin),
  which lists `base + path + /models` and sends one request to
  `base + path + endpoint` in the format the page derived from that address.
  Then it saves the installed runtime's executable and profile paths
  from the live completed job as `runtimeEnvironment` in the
  Desktop config. After sign-in, when reusing a completed job, or when the installer
  omits the runtime, it reads `GET /api/instances/desktop/runtime` for the current
  environment. The job's setup choice identifies the runtime for sign-in when available.
  On Windows that lookup can take minutes (#385, #549): the
  desktop waits for it while the installer answers, asks again after a
  dropped connection (the installer joins the running lookup), and gives up
  only after `RUNTIME_LOOKUP_LIMIT_MS` (10 minutes) with the typed `failure`
  `runtime_lookup_timed_out` or, once unreachable for the reconnect window,
  `runtime_lookup_unreachable`; the setup page words both. An install job
  the installer stops answering for that window fails with
  `installer_unreachable`, worded without asking to try again; any failed
  install shows the full error message with Back to choices and Report issue.
  After 15 seconds
  the status carries `waiting: "runtime"` and the page says what the bar
  waits on. Desktop also saves the runtime its `setupChoice` runs (`local-models` runs
  on Pi) as `preferredRuntime`. The daemon config carries that as
  `preferred_runtime`, and the daemon marks that runtime's diagnostic
  `preferred`, so TeamHub creates Another Me and the starter Agents on it
  while it is ready instead of on the first ready runtime. Then it signs in
  with the local owner account, switches the window to the server and
  enrolls this computer, so setup ends on a clean passwordless "Linger is ready"
  screen (title + "Open Linger" button, without exposing email/password or a
  redundant subtitle). The main process still keeps the owner-only
  `local-account.json` file (`setup-account.ts`) and `local.account.*` IPC
  handlers for internal/backward compatibility, while the ready page never
  renders local credentials. When the
  installer set a database from the earlier Simplex app aside
  (`simplex-backup-*` in the instance, see the local-installation package),
  the desktop logs `local_server.legacy_data_set_aside`, clears its
  enrollment so it enrolls this computer again in the fresh database, keeps
  that folder as `legacyBackup` in its config so this happens once, and the
  ready screen says where the earlier data went. On `/login` in pure-local
  Desktop mode (`window.lingerDesktop.localServer.owned()`), the web app
  silently runs `localAccount.available()` + `localAccount.signIn()` without
  rendering an email/password form (falling back to a minimal Retry / Save
  diagnostics recovery card if local services are not yet ready); `available()`
  is true only while the window shows the origin in `local-server.json`, the
  services are `ready` and TeamHub proves it is this installation's server
  (one check per 2 s at most). The proof: `proveLocalServer` posts a fresh
  32-byte nonce to TeamHub's own port (`POST /v0/local/identity` on
  `127.0.0.1:<source.ports.teamhub>` from `instance.json`) and compares,
  in constant time, its HMAC-SHA256 under `TEAMHUB_LOCAL_IDENTITY_KEY` (the
  instance's private `local-identity.key`, read by `readLocalIdentity`) over
  the nonce and the window's origin. The installer puts the key only in
  TeamHub's process environment, never in `services.env`, `native.env` or
  another service's environment, so no other local service can answer. A
  new key restarts TeamHub. It asks TeamHub's port rather than the web
  port, which a program could take and relay through. "Sign in with this
  computer's account": `localAccount.signIn()` (and install-time owner
  sign-in) first tries passwordless `signInWithLocalIdentity`, which proves
  the server and then posts a fresh nonce, Unix timestamp and domain-separated
  HMAC-SHA256 proof to `POST /v0/local/session` on TeamHub's port to mint a
  long-lived local owner session without reading `local-account.json`
  (surviving password and email changes, and refreshing the saved email in
  `local-account.json` from the verified `identity.account.email` payload);
  if an older TeamHub answers 404, it falls back
  to reading `local-account.json` in the main process and signing in with
  `signInWithPassword`. After the SPA changes the login email in Settings
  (`POST /v0/account/email`), it calls `window.lingerDesktop.localAccount.syncEmail()`
  (`local-account.sync-email`), which uses `fetchLocalOwnerEmail` (verifying
  the server, probing `POST /v0/local/session` for `identity.account.email`,
  and immediately logging that probe session out) to update `local-account.json`
  through `writeLocalLoginEmail` without trusting any renderer-supplied email
  and logs `local_server.account_email_synced`. After changing the password in
  Settings (`POST /v0/account/password`), the SPA calls
  `window.lingerDesktop.localAccount.syncPassword(newPassword)`
  (`local-account.sync-password`), which verifies the new password directly
  against the installed TeamHub server (`POST /v0/auth/login`, immediately
  logging the verification session out) before updating `local-account.json`
  through `writeLocalLoginPassword` and logging
  `local_server.account_password_synced`. On a 401 from TeamHub, the SPA silently calls
  `localAccount.signIn()` (with a 30 s failure cooldown and concurrent
  deduplication) unless the person explicitly logged out (persisted in
  `localStorage` across app restarts and new windows until the user signs back
  in), in which case it stays on `/login`. A failed
  proof logs `local_server.identity_unverified`
  with a reason (never the key, nonce or proof) and says "Linger on this
  computer is not responding."; the page gets only `{ ok }` or the reason it
  failed (mapped by status and error kind by `signInFailure`), never the
  password. Known gap: the proof covers TeamHub, not the web listener. If
  the web process dies and another program takes the web port while
  TeamHub stays up, the proof still passes and the sign-in sets the session
  cookies for the web origin, which that program then receives. The
  password never leaves for it, but the session does. Asking the web origin
  for a proof would not help, because the web server forwards `/v0` to
  TeamHub and a relay forwards it the same way; a fix needs a check that
  the web port belongs to the web process the installer started. Every
  existing session cookie for the origin has the same exposure.
  On a Mac older than `MIN_MACOS` (14.0, the `LSMinimumSystemVersion`
  `packaging/mac/package.py` writes), read with Electron's
  `process.getSystemVersion()`, it neither fetches Node.js nor runs the
  installer, and the failed step says "Linger needs macOS 14.0 or later.
  This Mac runs macOS <version>. Update macOS in System Settings > General >
  Software Update, then try again."; see
  [Packaging Details](../../docs/desktop-release.md#packaging-details) for
  where the minimum comes from.
  The welcome has three steps in one window of fixed size, with the main
  button in a fixed place (`data-stage` on the section: `intro`,
  `choose`, `settings`, `profile`). The intro shows only the mark and "Welcome to
  Linger"; its outline draws, it fills with ink, the dot drops in with one
  soft bounce, and the words rise. It never waits for the check of this
  computer: after `introMs` (2.6 s, 1.2 s with reduced motion; the page
  tests pass 0 unless they watch the intro) the mark flies along a curve
  into the picked card's mark (a
  shared-element move with a soft spring, about 780 ms) while the title
  fades and the cards rise in one after another. Step 1 ("Create your first
  agent") offers three source cards, each a title and one short line: Local
  model ("Running AI models on this device"), Model API key ("Connect with
  your own model API key") and Subscription ("Use your existing AI
  subscription"). Every card
  carries the same mark, with no colour per source: the picked one fills
  with ink and its dot pops in, the others show only its outline.
  The card picked first is the advice: the Local model when the
  localmodels report recommends `local-models` with a model that runs now
  and no subscription runtime is signed in, else Subscription (also while
  the check runs); Model API key (`byok`) is never picked. While the check (and a first
  download of the localmodels tool) runs, the Local model card can be
  picked and says "Checking this computer…" with a soft shimmer, no
  spinner and no tool names; Continue to it shows step 2's model card as
  a shimmering outline with Change and Set up workspace off until the answer fills
  it in. The advice settles once, when the answer arrives (the glider
  moves); a card the person picked, or went on with, never moves by
  itself. A local model that cannot run, or is held, shows its card
  disabled ("Not available here" or "Temporarily unavailable") with the reason and any
  Check again / driver actions inside the Local model card itself (keeping
  step 1 card heights and stage top offset stable across check completion),
  and Continue stays off while it is picked; a
  failed check says "Couldn't check this computer." Model API key and Subscription
  never wait for the check or use its answer. Step 2 (`settings`) shows the
  chosen source's settings with a one-line context lead, Workspace folder,
  Back (or Escape) and Continue. Step 3 (`profile`) collects a required
  display name (UTF-8 `<= 120` bytes) and an optional custom avatar via the
  clickable letter-avatar preview (aligning with Settings: JPEG/PNG/WebP
  client-side scaled to `<= 512px` and encoded to `<= 512 KiB` JPEG), with Back
  (or Escape) and Set up workspace before entering Step 4 (`installing`).
  `LocalServerModule.#applyProfile` applies the chosen profile best-effort via
  `PATCH /v0/tenants/{tenant}/account-profile` (sending `name`, UTF-8
  `<= 120` bytes, and optional `avatar_image`) before the workspace opens. The install location shows only
  when the default one fails its check, with the error and Change inline;
  setup takes no app keys. The Local model installs Pi with the planned
  model (`runtime: "local"`). Step 1 previews the eligible local model name and
  `PolyStrata` engine in the Local model card subtitle when catalog metadata is
  available. Step 2 shows it as a card: clean base name (`displayName` when
  present, else the kit name with any redundant ` · <engine>` suffix stripped
  when multiple engines exist), publisher (plus the inference engine suffix
  when the picker lists 2+ distinct engines), structured `Recommended` /
  `quantFidelity` / `PolyStrata` badges, `baselineComparison` savings line,
  quality (keeping the peer `docs/local-inference.md` names for high-fidelity
  builds while falling back to score bands for compact/ultra-compact builds),
  estimated speed, context window when reported, and a memory bar that splits
  discrete GPU VRAM from hybrid host System RAM on `fit === "gpu"` with
  `hostRamBytes > 0` instead of plotting VRAM against System RAM. Change opens
  a sheet that slides up with every model the kit lists here
  (`localModels.models`, from `listSetupModels` in the local-installation
  package), grouped cleanly by `groupId` when sibling builds share a family:
  name, publisher/quant/context/savings, size, engine chip (`llama.cpp` /
  `PolyStrata` / `Strata`, carrying `engineLabel` as its tooltip) whenever 2+
  distinct engines appear or an accelerated engine is listed, Best fit / Fastest
  / fidelity chips, and small Quality and Speed bars from the kit's numbers; a
  model that cannot fit is dimmed with what it needs ("Needs 96 GB of memory",
  rounded up to a common memory size, of which a model may use three quarters).
  Step 4 names the accelerated engine (e.g. "Downloading PolyStrata engine")
  while downloading it. Setup's words name no operating system except
  where a step is truly specific to one (the macOS permissions). A pick other than the kit's is priced again for
  this computer (`local.model.check`, the answer as state's `modelCheck`);
  Install waits for it and passes `model` only when one was picked. A check
  refused for its ports (`PORTS_IN_USE`, `PORT_PROBE_FAILED`) says so, and
  picking a refused model again checks it again. BYOK
  asks for the URL, API key and Model ID (with a refresh button that lists
  `/models` into the model combobox via `local.byok.models` and a `Test` button
  that checks the endpoint via `local.byok.check` inline) and always runs on Pi
  (`runtime: "pi"`); the URL picks the format (a path ending in a format's
  endpoint such as `/messages` or `/chat/completions` uses that format, a
  bare host gets `/v1`), and Install also checks the endpoint quietly
  (`local.byok.check`), showing an inline error only when it fails: the
  usual codes (`BYOK_UNREACHABLE`, `BYOK_CHECK_TIMEOUT`, `BYOK_AUTH_FAILED`,
  `BYOK_NOT_FOUND`, `BYOK_UPSTREAM_REJECTED`) get one short line, any other
  keeps the check's own message.
  Subscription lists Claude Code and Codex, each a name and one status
  line (Not connected, Preparing… with a bar, Authorizing…,
  Connected), read from this computer through the
  installer's headless commands (`setup-sources.ts`: `--runtime-status`,
  `--prepare-runtime`, `--runtime-login`); Claude Code and Codex offer a
  unified Connect button that installs the runtime when needed (`Preparing…`
  with a progress bar) and then automatically continues into OAuth
  authorization (`Authorizing…`, with the link, a code to paste or a device
  code, and Cancel) while the user stays on the Subscription settings step.
  Pi has no row: the installer installs
  it by itself when a source needs it. Continue is enabled
  only while Claude Code or Codex is connected and no subscription runtime is
  preparing or authorizing. With both connected, Codex is the default runtime and Claude Code
  is configured too (`linkedRuntimes`, `linked-runtimes.json` in the
  instance). BYOK and Subscription download no local model; Settings ›
  Models adds one later. While the Local model's installation downloads,
  its wait offers "Use Subscription or a model API key meanwhile"
  (`local.leave-local`), back to step 1: the installer's job is cancelled,
  the model keeps downloading into the model library in the background
  (`--download-local-model`, for Settings › Models), step 1's Local
  model card says "Downloading · NN%" and step 2 of the other source shows
  "Local model NN%". Setup asks nothing about the
  sign-in: the installer gives a new installation's owner `admin@gmail.com`
  (`DEFAULT_OWNER_EMAIL`) and a generated password in the owner-only
  `local-account.json`, and an existing or upgraded installation keeps its
  own. The ready screen stays completely passwordless (only the title, "Open
  Linger" CTA, and any legacy Simplex backup note); `local.account.*` IPC
  handlers remain in `setup-window.ts` for protocol compatibility only, while
  normal pure-local desktop launches authenticate silently through
  `localAccount.signIn()`.
  The recommendation follows the localmodels setup
  report (`installer.js --inspect`, run for the selected install location
  as the setup window opens and again when that location changes, including
  after a failed install). Checks keep their tool cache in the default home,
  leave alternative locations untouched, and never migrate installations.
  In the report, `local-models` is the planned model served by Pi, shown on
  step 2 by name and download size; otherwise the named runtime, with why
  there is no local model. The page words each reason by its code and the structured
  counts, GPU vendor, or numeric versions it carries (`gpuIndex`, `freeBytes`,
  `requiredBytes`, `detectedCudaVersion`, `requiredCudaVersion`,
  `driverVersion`, `gpuVendor`); the tool's message goes only to the main process log
  (`local_server.inspected`), never to the page. When `localmodels` reports an
  unavailable plan on a host without a supported GPU (from library `GPU_UNSUPPORTED`
  or `facts.gpu_vendor_class` when the library document is absent),
  `setup-plan.ts` surfaces `gpu-unsupported` with `gpuVendor` so Setup explains
  that managed local models require an NVIDIA GPU or Apple Silicon and points
  users toward a model API key (including an existing local server) or Subscription instead
  of saying no local model fits. The Local model card stays
  visible once the check ends: disabled, "Not available here", with that
  reason inside the card. For `cuda-driver-update-required` and
  `cuda-driver-version-unknown`, the page explains the NVIDIA graphics driver
  requirement (with required driver branch via `@linger/service-kit/nvidia-driver`),
  offers one-click verified Windows GeForce RTX driver installation
  (`driver.start-install`, downloading from NVIDIA's allowlisted CDN, verifying
  NVIDIA Authenticode signature before elevated silent install, and persisting
  `pendingDriverUpdate` across reboots), NVIDIA App launch on Windows
  (`driver.open-nvidia-app`), NVIDIA's official download and upgrade guide links
  (`SETUP_EXTERNAL_URLS`), and Check again (`local.recheck`), and auto-rechecks
  when installation completes or the setup window regains focus after a driver
  action.
  Off macOS the page names the system tray, not the menu bar.
  When the tool reports local models blocked now (`stack.state:
"blocked-now"`: the model fits the hardware, but other programs hold the
  memory it needs now; a tool before that field marks it by `basis:
"capacity"` or reason `free-memory-required`, either one), `setup-plan.ts`
  promotes the best confirmed fitting model (`fits_now: true` or
  `state: "loaded"`) from `localModels.models` when a memory or plan-selection
  hold still leaves a fitting library build, while `LocalServer` forwards that
  verdict directly and clears any prior `modelCheck` and picked model on
  `inspect()` / `recheck()`. In `setup.html`, Step 2 ignores a stale
  `pickedModel` that no longer fits after a recheck (unless `modelCheck` is
  actively reporting for it), gates Step 2 Continue on the selected model, and
  surfaces a memory reason whenever the selected model does not fit. When no
  fitting model is available, the local model shows on hold with `#local-recheck`
  and is not offered. `gpu-memory-required`
  names the GPU and its free against needed memory and says to close programs
  that use the GPU; `free-memory-required` names the target model alongside the
  required and available RAM counts when known (falling back to generic RAM
  counts when no model name is present). The page still words
  `gpu-ownership-unknown`, which localmodels 0.1.0.dev39 reports.
  `port-check-failed` (no port the stack needs could be confirmed free) is
  retryable: it says to wait and Check again rather than close programs.
  `ports-in-use` (other programs hold every LLM or decision port) is
  retryable too: it says to close those programs and Check again. Either
  port reason may follow another blocker, so the page words and rechecks
  every reason, not only the first. Step 1
  picks Subscription instead, and Check again
  (`local.recheck`) runs the check again. A tool before `stack.state` still
  recommends `local-models` there, so the installer's setup adapter
  (`packages/local-installation/src/setup-plan.ts`) replaces that pick with
  an installed runtime (signed-in first), else Codex; that override and the
  fallbacks go once the pinned tool reports `state`. The page adds no host rule of its own; while
  the check runs step 1 shows only a quiet loader (the first run also
  downloads the localmodels tool, counted by `download` event lines before
  the report). While installing, a step that downloads
  shows its bytes, what remains and the rate from the installer's byte
  counter (`localmodels.stack-progress/v1` for the local model and
  engine); a counter of one file (`partial`) shows only that file. When
  the check fails the installer picks, or Codex when it cannot inspect the
  computer either. It records the install location, source, origin and engine in
  `desktop/local-server.json` under the default home (written to a temporary
  file and renamed, so a power loss leaves the old record or none) and, while
  the window still uses that origin and the computer is enrolled, restarts the
  services on launch with `installer.js --resume`, which also restarts them
  when the instance's `user.env` changed. On a non-update warm launch when the
  saved origin already answers, `validateSourceRepository` passes, the HMAC
  `#checkServer` identity proof succeeds, `runtimeEnvironment` is non-empty,
  and no legacy source keys were moved, `LocalServer` enters `ready`
  immediately (`local_server.resume_fast_ready`) and runs `--resume`
  reconciliation asynchronously in the background (abortable on stop, reset, or
  a new resume, preserving the ready window on transient background failures
  while still adopting runtime updates). Bundled `.tar.zst` offline runtimes hash the
  compressed stream while decompressing into a staging directory and promote it
  only after digest and byte-count verification; Windows NSIS packaging stores
  pre-compressed archives (`.tar.gz`, `.tar.zst`, `.tgz`, `.zip`) with
  `SetCompress off`. Before it starts the installer
  (`--resume`, or the installer that sets up) it resolves an HTTP(S) proxy
  (`system-proxy.ts`, alongside the Node runtime check) in precedence order:
  `HTTPS_PROXY`/`https_proxy` in `process.env` (`environment`, inherited as-is),
  then the login shell's `HTTPS_PROXY`/`https_proxy` (`login shell`, waiting at
  most 1.5 s on `loginShellEnv` and accepting `http://`/`https://` URLs only so
  `socks5://` and hangs fall through), then Chromium's `session.resolveProxy`
  for the Soniox websocket URL (`system`, at most 1.5 s, taking the first
  choice of a fixed or PAC setting). It passes the resolved HTTP proxy as
  `LINGER_SYSTEM_HTTPS_PROXY` and any login-shell `NO_PROXY`/`no_proxy` as
  `LINGER_SYSTEM_NO_PROXY`; the installer gives them to TeamHub, node-services,
  and daemon `model-source` commands (including `#byokCommand`, which resolves
  against the BYOK endpoint URL so local/bypassed hosts stay direct).
  For the Computer daemon, an explicit `HTTPS_PROXY` or `ALL_PROXY` wins.
  Otherwise Desktop opens an authenticated HTTP proxy on a random IPv4
  loopback port per daemon. Desktop passes the relay in private
  `LINGER_RUNTIME_HTTPS_PROXY` and, unless HTTP is already configured,
  `LINGER_RUNTIME_HTTP_PROXY`. Only the Runtime environment receives those
  as standard proxy variables, replacing empty aliases regardless of case.
  The daemon, detached downloads and managed services retain the existing
  host proxy settings. The proxy asks Chromium for the actual HTTP or CONNECT
  origin on each new request or tunnel, independent of the Runtime and model vendor.
  The first DIRECT, HTTP(S) or SOCKS route wins. The pinned proxy-chain patch
  removes IPv6 URL brackets at the socket boundary. SOCKS4 resolves HTTP
  and CONNECT names locally to IPv4 and rejects IPv6 literals. SOCKS5
  resolves names upstream. A rejected, unsupported or timed-out (1.5 s)
  lookup fails that request without silently going direct.
  TLS stays end to end. Existing tunnels keep their route. An existing
  `HTTP_PROXY` is preserved. `NO_PROXY` keeps user entries, loopback and
  gateway/server hosts marked DIRECT at launch. The listener closes on
  cancelled launch or daemon exit. `computer_daemon.system_proxy` logs the
  source of routing and setup duration, never credentials or destinations.
  The installer logs `local_server.system_proxy` and still resolves its own
  proxy at launch. A failed lookup there starts the services without the
  proxy, and the next successful launch restarts them with
  it again. `UpdaterModule`'s release checks and downloads use
  `createProxiedFetch` (`system-proxy.ts`), which routes through an isolated
  in-memory Electron session (`linger-outbound-proxy`, `cache: false`)
  configured via `setProxy` when `process.env` or `loginShellEnv` defines an
  HTTPS proxy (merging `NO_PROXY` with loopback bypass rules) and otherwise
  uses `net.fetch` so macOS/Windows/Linux system proxies (fixed, PAC, SOCKS)
  work automatically, logging `desktop.outbound_proxy` (`source`, `ms`) once
  without the address (manual-redirect downloaders such as `followHttps` and
  `DriverUpdater` keep Node `fetch`, since Electron's `net.fetch` rejects 3xx
  responses under `redirect: "manual"`). When another program took the web
  port, the installer moves the services to a free one and reports the new
  origin (`details.origin`, or the setup job's `origin`). The record, the
  window's `serverUrl` and the `savedEnrollments` entry follow it together
  (`setServer` with the previous origin emits `server.moved`, not
  `server.changed`), so the Computer stays enrolled and the session cookies
  are not port-scoped. When `node-services` also (or independently) moved off
  a taken port, `LocalServer` reads the instance's `source.ports.nodeServices`
  after resume or a fast-ready move and updates the saved loopback `gatewayUrl`
  in `credential.json` through `Enrollment.syncLocalGatewayUrl` (emitting
  `computer.changed` to restart the daemon on the new port without changing the
  Computer identity or token; remote gateway URLs are never rewritten). The
  record and `serverUrl` change only together, so a later launch still resumes. A source folder removed since, or
  one the installer no longer accepts as a Linger checkout (such as one the
  earlier Simplex app unpacked, or this package's own folder with files
  missing since), is unpacked again from the app's package first and
  replaces the recorded one. The record also names the app
  version that unpacked the source; when this app brings another source
  package (it was installed over an older one), that launch unpacks it and
  resumes on it, showing "Updating Linger" when the app version increased and
  "Starting Linger" for a same-version source bundle refresh. Only when the
  installer reports the services serving from the new folder (`details.source`,
  compared after canonicalizing symlinks/paths on both sides) and the origin
  answers does it record that folder and schedule pruning the older one
  asynchronously after signaling `resume_ready` so removing the previous
  checkout never delays opening the window; otherwise the older services keep
  running from their folder, the record keeps naming it, and the start failure
  page's Retry moves them again. `LocalServer` marks `localServer: true` in
  `config.json` when it owns the active server (explicitly set to `false` on
  `server.changed` to another origin, preserved on `server.moved`, and cleared
  with `serverUrl` on reset while keeping `preferredRuntime`/`runtimeEnvironment`);
  during `LocalServer.start()`, when a Desktop-managed loopback config has
  `ENOENT` on `desktop/local-server.json` and the server does not answer, it
  logs `local_server.orphaned_config_reset` and runs `#reset()` (clearing
  credentials and enrollment via `Enrollment.unenroll()` and hiding the main
  window) so `SetupWindow.start()`, which evaluates `show` after `LocalServer`
  starts, opens Setup cleanly without disturbing external loopback dev servers.
  On macOS, bundled runtime copies clone via APFS when available and probe for
  `com.apple.quarantine` before running recursive `xattr -dr`. Before
  `UpdaterModule` announces an unpacked macOS bundle or Windows archive `ready`,
  `prepareUpdateTool` (resolving `resources/app/dist/installer` on Windows and
  `Contents/Resources/app/dist/installer` on macOS) best-effort pre-fetches
  that bundle's pinned `localmodels` tool (explicitly with `origin: "bundled"`
  so the incoming Shell's bundled archive stages cleanly without colliding with
  or mutating the running Shell's `<home>/tools/localmodels/active.json`) into
  the enrolled local installation's tool cache, pre-stages the staged bundle's packed source
  checkout, TeamHub binaries, and offline runtime directory or `.tar.zst`
  archive (when present) into the enrolled home's versioned source directory,
  and pre-stages its shared bundled Node.js binary (`runtime/bin/node.exe` to
  `<defaultHome>/desktop/node/v<version>/node.exe` on Windows, or
  `runtime/bin/node` to `.../bin/node` on macOS, logged as
  `local_server.update_node_prepared`) without mutating setup/resume progress or
  getting deleted by background pruning (failures warn as
  `update.prepare_failed` without blocking the app update). A prune never removes a folder a running process
  still starts from (`foldersInUse`; when processes cannot be listed, it
  removes nothing) and logs `local_server.source_in_use` instead. To keep a retired source folder
  during cleanup, create an empty `.linger-keep` in `<home>/desktop/source/<archive-hash-prefix>/`
  before upgrading. Cleanup skips the marked folder and logs `local_server.source_retained`.
  Removing the marker makes the folder eligible for the next cleanup. Staging the same archive
  again can still rebuild a damaged folder or replace its runtime. Keep a separate copy of edits
  you need to preserve through a repair.
  An app older than the recorded version
  (a downgrade) leaves the services on their newer source and logs
  `local_server.source_newer_than_app`. When local models fail to come back on a
  resume, the installer still brings up the services and reports
  `details.localModelsDegraded`, which the desktop logs as
  `local_server.local_models_unavailable` and exposes on
  `LocalServerStatus.localModelsDegraded` so the person can still reach the
  workspace and the Models page. If an older installer still fails a resume for
  the local model, the start failure names the stack's first known binding reason code
  (`details.reasons`, such as `pi-extensions-unavailable`) in its own words
  and, by `details.code` and `details.causeCode`, the action that works:
  Set Up Again for `LOCAL_MODELS_APPROVAL_REQUIRED` and for
  `LOCAL_MODELS_RECOVERY_REQUIRED` when `details.causeCode` indicates the saved
  plan cannot be re-applied without replanning (`STACK_REPLAN_FAILED`,
  `STACK_PLAN_CHANGED`, `STACK_APPROVAL_MISMATCH`, `STACK_PLAN_INVALID`), and
  Try Again or Set Up Again for transient `LOCAL_MODELS_RECOVERY_REQUIRED`
  failures (the resume applies the approved plan again). During an install,
  `LOCAL_MODELS_RECOVERY_REQUIRED` with `binding-unavailable` in
  `errorReasons` skips blind replanning and surfaces the structured reason copy;
  transient apply failures (`STACK_COMPONENT_FAILED`, `STACK_APPLY_INTERRUPTED`)
  after a plan was approved in the same run retry that approved plan once to
  resume downloads instead of forcing a replan, while other
  `LOCAL_MODELS_RECOVERY_REQUIRED` causes (including ones without a prior
  approval in the same run) still replan once, and `LOCAL_MODELS_UNAVAILABLE`
  selects user guidance by `errorCauseCode` (`HUB_UNREACHABLE`,
  `DISK_INSUFFICIENT`, retryable `PORT_PROBE_FAILED` and `PORTS_IN_USE`,
  `GPU_CONFLICT`,
  `STACK_PLAN_FAILED`, or memory when `MEMORY_INSUFFICIENT`/absent). Any other
  `LOCAL_MODELS_RECOVERY_REQUIRED` failure says the local model service didn't
  start or couldn't be verified and ends with
  `Details (<errorCauseCode>): <job message>`, which carries the localmodels
  tool's own reason; only `INSUFFICIENT_VRAM`, `VRAM_INSUFFICIENT`,
  `STACK_VRAM_INSUFFICIENT`, or a job with `errorGpuMemory` (a `library`
  refusal such as `LOAD_NO_ROOM` on a `gpu:<index>` pool) blames GPU memory.
  That failure is not retried on the same plan, since the GPU is still busy a moment later; the install replans once
  (a replan that only offers the plan that just failed keeps that failure as
  the reason), and if it still fails the error carries `local_model_gpu_memory` so the
  setup page says it in the person's language, with the free and needed GPU
  memory in GiB when the installer job has `errorGpuMemory`. While installing or resuming, `LocalServer`
  emits `local-server.busy` so `PowerGuard` keeps the system from suspending
  mid-download without toggling the saved `preventSleep` preference. An install that stopped
  before the computer enrolled is not resumed: setup shows again and Install
  finishes it, reusing a finished job only while its origin answers (a stopped
  server gets a new job, which starts the services again). It follows a
  running or finished job only when that job's `setupChoice` is what the
  person chose now (`local-models` for the local model; any but
  `local-models` for the installer's pick); otherwise it asks for a new job.
  The installer answers at once with that job `queued` and runs it once it
  has stopped the earlier one, such as a local model download that kept
  running after a quit or services still starting; setup polls the queued
  job like any other, so a subscription chosen since never shows the earlier
  download. The start failure
  page's Set Up Again forgets the record (`local-server.json`), clears the
  active enrollment while keeping per-origin `savedEnrollments` in
  `config.json` (`legacy_data_set_aside` clears `savedEnrollments` as well),
  clears the server address, and shows setup; the instance and its data stay.
  `Enrollment` (`src/main/enrollment.ts`) sends the local `daemon_id` derived
  from `<userData>/computer/state/daemon-identity.json`'s public key along
  with any remembered `computerId` for that origin and owner so re-enrolling or
  recovering an interrupted exchange renews the existing Computer ID and
  surfaces `DAEMON_IDENTITY_IN_USE` / `DAEMON_IDENTITY_MISMATCH` conflicts.
  It sends `daemon_id` only when the server's `/v0/me` lists the
  `local_computer_enrollment_daemon_id` server capability; a TeamHub older
  than the desktop omits it and would reject the field. `config.json` keeps
  the `daemonId` the active enrollment named, and at start an enrollment that
  named none or another one is renewed once the server lists the capability,
  so a computer an earlier Set Up Again paired anew gets back the Computer
  that holds its Daemon Identity, with its Agents. TeamHub removes the Computer
  the renewal named when it never bound a Daemon Identity and has no Agents
  (the orphan that earlier Set Up Again left), in the same transaction.
  Before installing or resuming it moves the
  `COMPOSIO_API_KEY`, `SONIOX_API_KEY`, `XAI_API_KEY`, `OPENAI_LIVE_API_KEY` and `TZ` of an unpacked
  source package's `.env` into `<home>/instances/desktop/user.env` once and
  deletes that `.env` (never a `LINGER_CHECKOUT`'s), logging only the names
  of other values it drops; the installer reads only `user.env` for the
  desktop. Setup fails immediately on `identity_conflict`, `auth_failed`, or
  `upgrade_required` daemon connection states (`computer-daemon.ts` maps
  `identity-conflict` to `identity_conflict`, and `status.ts` summarizes it as
  an error asking to reconnect), then waits up to five minutes for the
  server to create the Another Me and for the enrolled Computer to report
  `online` when `local-computers` is served; on timeout it reads
  `local-computers` and says what is missing (offline computer, no writable
  folder, or no signed-in runtime with each runtime's reported state) and logs
  `local_server.another_me_missing` or
  `local_server.computer_offline_after_agents`. The setup page sends no
  keys; the Composio key is set in Linger's Settings › Security › API keys.
  `local.start` still accepts it (`provider-keys.ts`); voice keys are saved in the app,
  and a `SONIOX_API_KEY`, `XAI_API_KEY` or `OPENAI_LIVE_API_KEY` written into `user.env` by hand
  still reaches the services and overrides the app's. Keys sent with `local.start` are saved
  before the installer starts (`installer.js --instance desktop --user-keys`,
  the keys on stdin) into the owner-only `instances/desktop/user.env` of the
  install location, and the page only learns which keys are saved. Both
  engines pass them to the services whenever they are configured (an edit
  runs a new job even after a finished one); Native also starts its bundled
  LiveKit whenever this computer has voice tools, with or without a voice
  key (see Source Package and Release). Keys sent this way change
  only on the next `local.start`.
  When the setup window opens and runs `inspect()`, in addition to prewarming
  Node, `LocalServer` silently pre-stages a bundled local source archive (source
  skeleton, TeamHub binaries, and offline native runtime) into the default home
  (`#startPrestage`, skipped for remote URLs, developer checkouts, unsupported
  macOS, or custom locations; on Windows it checks `windowsPrivateLocation`
  first and never mutates setup UI progress or phase). BYOK and local models
  connect directly to Linger's bundled Pi with no separate Bifrost gateway:
  inspection, BYOK model listing and endpoint tests download nothing. Closing
  the setup window (`cancelPrestage()`) or switching the install location
  (`chooseLocation()`) cancels the idle pre-stage, while `runChild` awaits child
  exit on abort and `#prestageSettling` drains prior cleanup so `.partial`
  cleanup and TeamHub unquarantine abort cleanup never race a subsequent
  install. Starting Install joins or reuses an in-flight or completed same-home
  pre-stage, so `hosts.file_lock` is free and `library download` can resume
  partial downloads with live progress instead of blocking on the lock. A byte
  counter's `subject` (installer `ProgressCounter.subject`, `source` for the
  desktop's own source download) carries into `transfer.subject`/`name`, and
  the page's line words only fetched bytes as downloads (`bundled` keeps the
  step's words); the "Use Subscription or a model API key meanwhile" button stays for
  the whole local-model install, and `leaveLocalModel()` seeds the background
  model download from the last `model` transfer. During
  installation, `InstallerApi.run` and `#awaitAgents` use fast initial polling
  (`200 ms` for the first 10 s via `pollDelayMs`, then falling back to
  `basePollMs`); once `services` succeeds or `account` begins running,
  `LocalServer` triggers one deduplicated cookieless
  `WindowManager.prewarmAssets(origin)`; once `installer_job` completes without
  sign-in required, `loadRuntime`, `handleLegacyBackup`, and `signInOwner` run
  in parallel (with a scoped `AbortController` so any failure cancels a pending
  runtime lookup) before recording state, calling `enroll()`, awaiting agents
  and pruning old sources, and only then preloading the hidden window
  (`preloadAuthenticated`, while `setServer(..., { reason: "local_ready" })`
  defers navigating an already-hidden window so re-setup follows the same
  post-agent preload timing).
- `src/main/updater.ts` and `src/main/update-download.ts`: `UpdaterModule` defers startup leftover cleanup
  (`.Linger-old-*` and stale `.Linger-update-*` in `downloadDirectory` as well
  as legacy entries beside the macOS app bundle or Windows `installDir`, plus
  stale downloads and update helper copies, while preserving active downloads
  and any staged update)
  until 5 s after `local-server.busy` clears (pausing while busy, with a 60 s
  fallback when no busy event arrives), runs it at most once via a memoized
  promise, and flushes or coalesces onto any in-flight cleanup before
  downloading in `check()`. Shell package downloads (`downloadUpdatePackage` in
  `update-download.ts`) stream into a SHA-256-keyed
  `<file>.<sha16>.part` file, report throttled live byte progress
  (`downloadProgress()` + `update.progress` -> `DesktopUpdateState.progress`
  with `scope: "shell"`), abort in-flight HTTP requests and stream reads cleanly
  on `stop()` or `install()` takeover while keeping valid `.part` progress,
  automatically resume interrupted or prematurely truncated transfers
  (`ERR_NETWORK_CHANGED`, dropped sockets, capped `206` sub-ranges, or
  `408/429/5xx`) via HTTP `Range` (+ strong-`ETag` `If-Range`) across bounded
  retries and manual `Retry` checks, preserve valid `.part` progress across
  non-corrupt `401`/`403`/`404` failures, fall back cleanly to a full overwrite
  on `200`/`416` or invalid `Content-Range`, and verify the complete file size
  and SHA-256 before promoting `.part` to `<file>` via `renameRetrying`. While an update is already staged (`ready`),
  `check()` still re-checks the signed feed (coalesced on a single in-flight
  promise), keeps `ready` intact across transient fetch/checksum/404 errors
  with exponential backoff retries (`#consecutiveCheckFailures > 0`), drops to
  `checking` immediately before re-staging if the staged artifact vanished from
  disk, stages strictly newer releases alongside the prior stage
  (disambiguating colliding unversioned `windows-setup` filenames with
  `${version}-`), atomically swaps and deletes the superseded stage once
  `prepareUpdate` completes, and aborts in-flight `prepareUpdate` while
  discarding the newer stage if `install()` enters `waiting`/`installing`
  first. On installed Windows builds (`windows-setup` with
  `installDir`), when the signed manifest includes `win32-x64-archive`
  (`archivePackageFor`, pointing to `Linger-<ver>-windows-x64-portable.zip`
  while keeping `win32-x64` at `setup.exe` for older clients), it downloads and
  verifies the zip, extracts it in the background with `unpackArchive`
  (stripping the zip's top-level `Linger` folder) into
  `<parent>\.Linger-update-<ver>\Linger`, removes the
  zip, and runs `prepareUpdate` before announcing `ready`; on install it copies
  `resources\computer\linger-computer-daemon.exe` and a 0600 JSON apply config
  into `downloadDirectory` (outside both `installDir` and `stagedDir`, writing
  helper logs to `logDirectory` / `<userData>/logs` so diagnostics retain them
  across restarts), spawns `apply-windows-update` detached with
  `downloadDirectory` as its cwd (retrying transient
  `EBUSY`/`EPERM`/`EACCES` Defender locks), and calls `quit()` while leaving
  warm local services running. When `win32-x64-archive` or `installDir` is
  absent, it falls back cleanly to downloading and running `setup.exe`
  (`/update /relaunch`).
  Windows refuses to rename a directory that is any process's cwd, so on
  Windows `main()` also moves the main process's cwd from `installDir` to
  `<userData>` (`working-directory.ts`) before any module starts, so the
  children modules spawn (some outlive the app) inherit it. Chromium's helper
  processes (GPU, network service) start before `app.whenReady()` and keep
  `installDir`, but exit with the main process within the swap helper's
  rename retry window. A failure logs `app.chdir_failed` and startup
  continues.
  On packaged macOS builds (`app-bundle`), updates verify write access to the
  bundle's parent directory before downloading, unpack `.Linger-update-<ver>`
  and move replaced `.Linger-old-<timestamp>` bundles inside `downloadDirectory`
  (`<userData>/updates`) when it shares a volume with the installed `.app`
  bundle so `/Applications` stays clean (falling back to a same-directory
  `.Linger-old-<timestamp>` backup when `Linger.app` itself is not user-writable,
  falling back to staging and swapping beside the bundle on cross-volume mounts,
  and restoring the replaced bundle if the second rename fails), and update and
  permission restarts use a
  detached LaunchServices helper (`src/main/macos-relaunch.ts`) instead of
  `app.relaunch()`: after `host.stop("update")`, the helper waits for the
  outgoing PID to exit, runs `lsregister -f` on the `.app` bundle, and launches
  it via `/usr/bin/open -n` (falling back to `app.relaunch()` only if spawning
  the helper fails), so macOS assigns a fresh LaunchServices/TCC identity to the
  replaced bundle.
- `src/main/diagnostics.ts`: Diagnostics, "Show Logs" (opens
  `<userData>/logs`) and "Save Diagnostics" (a redacted
  `linger-diagnostics-<time>.zip` in Downloads) for the setup page's failed
  step, the start failure page and the tray; the Web client's Account popover
  ("Save diagnostics…") and error/recovery surfaces (the unreachable
  connection-diagnostics modal, the pure-local `/login` recovery card, and the
  local speech runtime failure card) run the same save through the preload's
  `diagnostics.save`. The zip holds the
  Desktop logs and `config.json`, the installer job JSON, private installer
  region cache (`installer/region.json`, which stores only schema, region,
  timestamp, and method — never proxy URLs or credentials), and logs
  (including the last two `installer --resume` runs' `resume.log`), the
  instance JSON and service logs under each install home. Credential files (`gateway.json`, `caller.key`,
  `control.key`, `credential.json`, `launch.html`, `*.env`, `*.input.json`,
  keys, cookies, databases) never go in, every saved voice key is replaced
  wherever a log printed it, and every text passes through `redact` plus a
  secret-key JSON filter, and the person's home folder becomes `~`. It also
  bundles the newest bounded `localmodels` active source state
  (`runtime/localmodels/state/model-source.json`), state files
  (`runtime/localmodels/state/region.json`, `runtime-index.json`), domain job
  records and logs (`runtime/localmodels/state/{library,speech,tts}/jobs/*.{json,log}`),
  per-model library records (`runtime/localmodels/state/library/models/*.json`),
  kit selection metadata (`tools/localmodels/{active,bundled,rejected}.json`),
  daemon job JSONL streams (`<userData>/computer/state/local-models/jobs/*.jsonl`),
  stack run records (`runtime/localmodels/state/stacks/*.run.json` and `.progress`),
  local deployment records (`runtime/localmodels/state/deployments/local/*.json`),
  and deployment engine logs (`runtime/localmodels/models/deployments/*/server.log` and `engine.log`),
  capped in count and byte size and excluding `byok.json`,
  `byok-credentials.json`, `api-key` (including speech/TTS sidecar keys), `*.key`, and model weights. `summary.json`
  and `local_server.install_failed` record the installer's own `stage` (such as
  `runtime` vs `services`) and structured `errorCode` / `errorCauseCode`
  alongside the setup UI `step`. It imports no Electron API, so it is tested
  with Windows paths on any platform.
- `src/main/diagnostics-upload.ts`: "Send Diagnostics" (the setup page's Report issue), the
  start failure page and the tray, shown only while a receiver is set up
  (`diagnosticsUploadUrl` in `config.json`, else `HOSTED_DIAGNOSTICS_UPLOAD_URL`, which `build.mjs` bakes
  in from the release pipeline's `LINGER_DIAGNOSTICS_UPLOAD_URL` secret and
  leaves unset in other builds). `DiagnosticsSender` builds the zip
  into `<userData>/diagnostics-outbox`, waits for consent showing every file,
  the size and the host, uploads it with the
  [`linger.diagnostics-upload/v1`](../../docs/diagnostics-upload.md)
  protocol and shows the receiver's report id; a retryable failure keeps the
  zip for Try Again. The setup page draws the flow itself; the tray and the
  start failure page use native dialogs (`diagnostics-dialogs.ts`).
- `src/main/window-manager.ts`: one `BaseWindow` with two views, the title bar
  (`app://shell/titlebar`) and the SPA. macOS keeps native traffic lights,
  Windows uses `titleBarOverlay`, Linux draws its own controls. The title bar
  shows only the name Linger: no navigation buttons and no server address.
  Closing hides
  the window to the tray when a tray host can reopen it; on Linux,
  `TrayModule.checkAvailable()` probes `org.freedesktop.DBus.NameHasOwner` and
  `IsStatusNotifierHostRegistered` live on close (`src/main/linux-tray-probe.ts`),
  and only a confirmed registered host allows hiding. If `DBUS_SESSION_BUS_ADDRESS`
  is unset, the probe runs only when an absolute `XDG_RUNTIME_DIR` contains
  a `bus` socket. Without a reachable host, close requests an orderly quit
  and `tray.linux_host_unavailable` records the reason. Closing the setup
  window quits the app while un-enrolled and
  idle/failed, and stays alive when an installation (`preparing`/`installing`/`ready`),
  subscription runtime install/sign-in, Windows NVIDIA driver install, or visible
  main window is active; opening Linger again (a second launch, the Dock, the
  tray) shows setup until the computer is enrolled (`app-window.ts`), the main
  window after. `AppLifecycle` in `app-window.ts` queues `second-instance` and
  `activate` requests arriving before `ModuleHost.start()` finishes and flushes
  them once modules start (dropping them on quit or startup failure), and
  `SetupWindowModule.showApp()` / `show()` ignore calls before start or after
  stop. The main window's server form
  without a server says Back to Setup instead of Cancel.
  Main window loading policy (`windowLoadDecision` in `src/main/navigation.ts`):
  all server loads (`boot`, `local_ready`, `resume_ready`, `resume_revived`,
  `server_changed`, `port_moved`, `retry`, `prewarm`) pass through one decision
  helper so duplicate `loadURL` calls on hot start are skipped when the target
  origin is already loaded or pending without a shell page or load failure,
  while `resume_revived` (emitted when `--resume` reports a cold start)
  reloads the same origin without hijacking a window
  viewing another server. `BaseWindow`
  is created with `show: false` and revealed on the first `did-finish-load` or
  `did-fail-load` after `show()`, with a short 1500 ms timeout fallback so a
  stalled load still reveals the window; `preloadAuthenticated` loads the
  enrolled server in the hidden window without showing it, and `prewarmAssets`
  warms `/` and `/assets/*` in `session.defaultSession`'s HTTP cache. Setup
  handoff (`finish` -> `WindowManager.openFromSetup()`) verifies a hidden
  preloaded window is cleanly loaded on the server origin and not showing a Web
  route error surface (bounded 250 ms DOM probe for `[data-route-error-surface]`
  or legacy `main.unreachable-stage[data-state]`), reloading while hidden if it
  failed or landed on an error surface and waiting on `#pendingShow` if a
  preload is still in flight. Reopening a hidden window via `show()` likewise
  reloads when it is stuck on a failed load
  (`showingShellPage === "none" && loadFailed`) or `app://offline` for a
  configured server, while leaving `starting` and `start-failed` shell recovery
  pages intact. On
  launch the window loads `serverUrl` without a blocking HTTP probe; if
  `did-fail-load` fires for the current `serverUrl` and
  `localServer.isStarting(serverUrl)` sees an active resume (or a valid
  matching `local-server.json` before `LocalServer.start()` runs), it shows the
  Starting page instead of `offline.html`; stale failures from an older port
  are ignored. `window.did_finish_load` logs
  `{ reason, duration_ms, target }` with origin + pathname only (never query or
  hash), and `LocalServer` resume emits `local_server.resume_started`,
  `local_server.resume_stage` (`stage`, `ms`),
  `local_server.installer_resume_timings` (`path`, `probe_ms`, `total_ms`, and
  optional stage durations when reported by `installer.js --resume`),
  `local_server.resume_succeeded` (`total_ms`), and `local_server.resume_failed`
  (`stage`, `total_ms`,
  redacted `error` bounded to 500 chars with query/hash stripped). A resume
  whose saved BYOK gateway did not come back still succeeds and logs
  `local_server.byok_gateway_unavailable` (`code`, `message`); the Computer
  mounts the gateway again before the next Run on it. Once ready, a server
  the window shows can still stop: its supervisor restarts it, and the
  desktop resumes it like a launch when it does not answer
  (`local_server.unreachable_resume` with `trigger`): at once on
  `local-server.retry`, and after `UNREACHABLE_GRACE_MS` (longer than the
  supervisor's restart delays) on `local-server.unreachable` (WindowManager
  emits it when it shows `offline.html` for a failed load) or the
  `WATCH_MS` watch. Readiness probes (`answers`) check `HEAD /readyz` first
  (falling back to `HEAD /` when an older server returns 404) so a web host
  whose TeamHub or database upstream is down is not mistaken for ready. Those
  two resume at most once a minute, and only after
  `UNREACHABLE_PROBES` checks in a row spread over the grace went unanswered,
  each allowed `UNREACHABLE_PROBE_TIMEOUT_MS` (longer than the launch's 1 s
  fast check), so a server slowed by heavy load is not taken for a stopped
  one; a resume that fails shows the start failure page as on launch.
- `src/main/voice-window.ts`: the floating voice window. Electron cannot open
  Document Picture-in-Picture windows, so the SPA opens a small native window
  with `window.open("")` under the target `linger-voice-window-<n>`
  (`voiceWindowRequest` in `navigation.ts` allows only that, from the server's
  page; every other `window.open` is still denied) and renders its Voice Mode
  or Recording window into it, so the call and its state stay in the main
  page. The window is always on top (on every macOS Space), has no
  parent so it stays up when the main window is minimized or closed to the
  tray, and closes with the page (reload, crash, main window closed). On Linux,
  a direct user/WM `close` (never main-process teardown) cancels Electron's
  default `beforeunload`/graceful-close wait on the `about:blank` popup and
  calls `child.destroy()`, which emits `closed` and destroys the guest
  `WebContents` so X11 never leaves a lingering CDP target or traps Voice Mode
  open; macOS and Windows keep normal `close` / `pagehide` dispatch for older
  Web releases, and `closed` notifies the opener over `voice-window.closed`
  with the window's frame name on all platforms.
  While it is open the page is not background-throttled. Only a window the main
  page
  itself opened is kept; one from a frame in it is destroyed. It opens at the
  bottom right of the main window's screen. Recording (`linger-voice-window-<n>`)
  keeps its native title bar and resizes down to 240x96. On macOS (`darwin`)
  and Windows (`win32`), Voice Mode (`linger-voice-window-island-inset-<n>`,
  negotiated via `lingerDesktop.voiceWindow.framelessIsland` and
  `framelessIslandInset`, while legacy `linger-voice-window-island-<n>` pages
  keep `inset: 0` at `360x48` for mixed-version compatibility) opens as a
  frameless transparent capsule (`392x80`, wrapping the `360x48` pill in a
  16 px transparent outer shadow buffer so CSS draws the floating drop shadow
  while `hasShadow: false`, `roundedCorners: false`, and on Windows
  `thickFrame: false` prevent macOS's 1 px dark NSWindow border line and
  Windows DWM rectangular frame/shadow/focus-loss corner artifacts outside the
  CSS pill, and initial placement subtracts the inset so the visible pill keeps
  the same 24 px screen margin), with explicit initial bounds clamped to the
  display work area so Chromium's `window.open` popup minimum height does not
  clamp it and `resizable: false` throughout to avoid Electron's unsupported
  resizable-transparent window combination, matching the in-page pill and moved
  via `-webkit-app-region: drag`; expanding or collapsing the conversation
  drawer resizes it programmatically through `lingerDesktop.voiceWindow.setBounds`
  (`IPC.voiceWindowSetBounds`, clamping both `setMinimumSize` and `setBounds`
  to the display work area, returning `{ applied, bounds }` measured from the
  native window so the SPA never assumes an unapplied resize, returning to
  `360x48` plus any active banner/footer and shadow buffer when collapsed and at
  least `360x200` plus shadow buffer when expanded). Linux stays on the
  framed window path because transparent windows depend on an active
  compositor. Its title is the one
  the page gives it in the interface language (in English, "Meeting"); a blank
  title keeps "Linger". It cannot be minimized, and closing it ends the call or
  the recording. `lingerDesktop.voiceWindow.floats` tells the SPA the app
  supports floating voice windows (an app without `voiceWindow` keeps in-page
  windows), and `lingerDesktop.voiceWindow.showMainWindow` (main-frame
  same-origin IPC) restores and focuses the main window when a floating voice
  window navigates it (for example to Settings › Voice).
  Stacking (`voiceWindowLevel`, `voiceWindowOptions`): macOS floats it at
  `floating` on every Space and over full-screen apps; Windows and Linux use
  `pop-up-menu`, because Electron moves a Windows window at the levels up to
  `status` behind the taskbar each time it is activated. It is left out of
  the Windows taskbar. The main window showing, restoring or taking focus,
  and a display being added, removed or changed, call `setAlwaysOnTop(true)`
  again, which only restacks it; never toggle it off and on (on Windows that
  drops other apps' always-on-top windows).
- `src/shell/*.html`: app-owned pages (title bar, offline/setup page). They
  have no network access and talk to the main process via `src/preload/shell.ts`.
  Their text lives in the `*.messages.ts` beside them; the main process
  serves each page through `localizePage` (`src/i18n/page.ts`), which adds the
  page's messages in the current language and the small runtime in
  `src/shell/messages.html` (`t`, `tSpans`, and `data-t` / `data-t-<attribute>`
  fill-in). Markup carries message names, never English or translated text.
  The setup page stays sandboxed with `window.open` and navigation blocked;
  its NVIDIA driver links call
  `setup.run({ op: "external.open", url })`, which accepts only the exact
  HTTPS URLs listed in `SETUP_EXTERNAL_URLS` (`src/shared/setup.ts`) and opens
  them through `shell.openExternal`.
- `src/i18n`: the shell's languages (English and Simplified Chinese) on the
  shared core `@linger/service-kit/messages`. `language.ts` matches a language
  and formats messages; `locales/zh-CN.json` is the shell's Chinese catalog,
  one namespace per `*.messages.ts`, following the Web glossary
  (`apps/web/src/i18n/locales/zh-CN.glossary.md`). `catalog.test.ts` finds
  every `*.messages.ts` and fails on a missing or extra translation, a changed
  placeholder or tag, or a page naming a message it lacks.
- `src/main/language.ts`: Language. The shell follows the language picked in
  the Web client's Settings, which the SPA reports (`language.set`) once a
  choice is stored; the main process keeps it in its config. Before any
  choice it follows the system's preferred languages (Simplified Chinese for
  `zh`, `zh-CN`, `zh-Hans-*`; English otherwise). A change emits
  `language.changed`: the tray menu and status rebuild, the title bar reloads,
  and the offline page takes it on its next load. The setup page takes the
  language when it opens; it runs before the SPA has ever reported one, so it
  uses the stored choice or the system's language. Main-process text (menus,
  dialogs, notifications) uses `Language.t` with the messages in
  `src/main/*.messages.ts`; a message missing from the catalog shows in
  English. Errors from transfers and servers stay in English.
- `src/preload/index.ts`: the only SPA API, `window.lingerDesktop`. Its
  `update` reads the Updater's state (without the release page URL) and runs
  the tray's install and check, for the SPA's account menu; `settings` exposes
  `preventSleep` (`get`, `set`, `onChange`) so Settings › Computers mirrors and
  stays in sync with the tray's Prevent Sleep toggle; `driverUpdate`
  (`src/main/driver-updater.ts`, `src/main/windows-driver-platform.ts`) detects
  and launches NVIDIA App / GeForce Experience on Windows, opens the allowlisted
  NVIDIA download/guide URLs, and on Windows x64 runs verified one-click GeForce
  RTX DCH WHQL downloads (allowlisted CDN, Windows Authenticode check, elevated
  `-s -noreboot -noeula` install, `PowerGuard` sleep block, and `config.json`
  `pendingDriverUpdate` post-reboot resume) with `getInstallState` /
  `onInstallState` / `startInstall` / `clearInstallState`; and
  `localServer.owned()` reports whether the window points at this app's own
  local installation regardless of startup/resume readiness, so the SPA can hide
  CLI daemon download entry points even during hot start or install-time
  preload; and optional `piRuntime.prewarm(reason)` (main-frame, same-origin
  guarded `pi-runtime.prewarm`) lets Settings › Models trigger intent-based Pi
  prewarming on the local Desktop computer.
- `src/main/bundled-pi-prewarm.ts`: `BundledPiPrewarmer` silently runs the
  bundled Pi CLI (`resources/cli/computer-tools/bin/pi.exe` on Windows,
  `bin/pi` on POSIX) with hardcoded `["--version"]` and sanitized child
  environment (`ELECTRON_RUN_AS_NODE`, `NODE_PATH`, and `NODE_OPTIONS`
  stripped) at most once per app session to warm OS/AV scanning and Node.js
  compile cache. It never runs on app startup, initial setup load, auto-advice,
  arrow-key traversal across setup cards, or any Codex, Claude Code,
  Antigravity, Subscription, remote-computer, or Voice path; it triggers only
  on explicit user intent for Local Model, BYOK, or Pi in the Setup wizard
  (`local.pi.prewarm` on explicit card click/commit, continuing into Local/BYOK
  settings, opening the sign-in BYOK form, or deterministic Pi-only setup
  commands) or Settings › Models on this local Desktop computer (when already
  on `local`/`byok`, when explicitly opening the `BYOK` tab, or when initiating
  a local model `Download`, `Load`, or `Use for Agents` action — never when a
  Subscription computer opens Settings › Models or visits `Voice`). A bounded
  45 s timeout and a `BundledPiPrewarm` shutdown module in `ModuleHost.stop()`
  tear down any in-flight process tree (`taskkill /T /F` with direct
  `child.kill()` fallback on spawn error, non-zero exit, or `stopWaitMs`
  timeout on Windows; `SIGTERM` -> `SIGKILL` on POSIX, bounded to 2.5 s) so
  quit, restart, and updates never leak handles.
- `src/shared/api.ts`, `src/shared/shell.ts`: preload contract types and IPC
  channel names.
- `src/main/computer-daemon.ts`: ComputerDaemon. While the computer is
  enrolled it writes `<userData>/computer/config.json` (owner-only; Computer
  id, name, Gateway URL, workspace grants and the bundled teamhub CLI
  directory) and starts `linger-computer-daemon --config <file>` with the
  credential in `LINGER_COMPUTER_TOKEN` (`gateway.token_env`). The config's
  `desktop` section puts the daemon in Desktop mode: no self-update, it exits
  when its stdin closes, and it reports `{"type":"status",...}` lines on
  stdout (`gateway_state`, `active_operations`, `active_model_invokes`, and
  optional `computer_use_apps` listing active per-app Computer Use sessions).
  `active_operations` drives the tray busy state, quit confirmation, idle
  restarts, updater waiting and the SPA status (`runtime.activity`);
  `computer_use_apps` drives the tray purple Computer Use indicator and
  per-app "Stop Using <App>" / "Stop All Computer Use" menu actions, which
  write `{"type":"computer_use.stop_app","bundle_id":"...","pid":...}` and
  `{"type":"computer_use.stop_all"}` to the daemon's stdin;
  `active_model_invokes` (omitted by older daemons, treated as `0`) emits
  `runtime.model_activity` for `PowerGuard` only, so background model calls
  (Memory, Wiki) hold `prevent-app-suspension` while running and through a
  short release tail (`MODEL_ACTIVITY_TAIL_MS`) without marking the Computer
  busy. Its log goes to
  `<userData>/logs/computer-daemon.log`. Crashes and launch failures retry
  with backoff. The Desktop reports the reason after three consecutive
  attempts fail before the daemon reports a status. The exit log
  (`computer_daemon.exited`) records the last stderr line outside the
  daemon's log records, when present, or the `panic:` line for a Go panic.
  A synchronous launch failure logs the error as `computer_daemon.launch_failed`.
  Invalid launch arguments are reported without their values.
  New folders or a new name restart the daemon once tasks finish.
  On macOS it writes `{"type":"hello","features":["permissions.v1"]}` to
  the daemon's stdin after spawn and answers `permission.request` lines with
  `permission.response` from `src/main/system-permissions.ts` (the app's
  own Screen Recording, Accessibility, and Microphone permissions; Screen
  Recording and Accessibility are what shell commands of Agents are attributed
  to, and Microphone is exposed over `lingerDesktop.permissions.act` so Web
  voice surfaces can open `Privacy_Microphone` or relaunch the app); a
  `relaunch` request is answered, then quits and relaunches the app. On macOS,
  `WindowManagerModule` also gates `session.defaultSession` audio `media`
  checks and requests against `systemPreferences.getMediaAccessStatus("microphone")`
  and `askForMediaAccess("microphone")`, prompting once on `not-determined` and
  denying `denied`/`restricted` rather than allowing Chromium to receive
  silent zero-filled PCM buffers from CoreAudio. The permission card in the SPA running this
  computer's own Computer takes Linger's steps (prompt, System Settings,
  relaunch) through `lingerDesktop.permissions.act`. The permission subject
  selects the settings action. Linger registers its own screen capture before
  opening Screen Recording settings. A `computer_use` settings action opens
  the system pane directly. Other pages send steps through TeamHub to the daemon.
- A packaged macOS app starts the signed embedded driver for each enrolled
  Computer daemon with a matching credential. The first daemon config already
  contains its private socket. Window startup proceeds during driver startup.
  Enrollment uses its normal identity request. Driver selection needs no
  TeamHub capability, session cookie, or extra network request. A driver crash
  retries within the same daemon lifetime. Daemon exit, unenrollment, and app
  quit retire that driver and its retries. A new daemon gets a fresh socket.
  Standalone Computers and unpackaged clients retain their existing mode.
  Verify the test build on a fresh macOS account: grant only Linger Screen
  Recording and Accessibility, then capture a test window, click its text
  field, and type into it. Linger owns both grants in embedded mode.
  A settings visit alone does not request a relaunch. If the owner enables
  Screen Recording there and defers the macOS restart, they must quit and
  reopen Linger to apply the grant.
- `src/main/imessage.ts`: IMessage (macOS only), chatting with Another Me
  from Messages. It keeps `imessage` in `config.json` (`enabled`,
  `automationAsked`, and up to ten `handles`: the person's own phone numbers
  as `+` and digits and Apple ID emails lowercased, normalized by
  `normalizeIMessageHandle` in `config.ts`; a damaged block resets only
  itself), and one status view (`imsg` runtime state, the checks below,
  `ready`, `bridge`) that it emits as `imessage.changed` and the SPA reads
  through `lingerDesktop.imessage`; every status read checks again, and a
  check in flight is shared. `imessage-permissions.ts` reads
  `~/Library/Messages/chat.db` for Full Disk Access (missing:
  `messagesNotSetUp`) and, only after the person pressed Allow once
  (`automationAsked`), counts enabled iMessage accounts in Messages with
  AppleScript, which both asks to control Messages (`-1743` is denied) and
  tells whether iMessage is signed in.
  `imsg-runtime.ts` installs the pinned `imsg` release
  (https://github.com/openclaw/imsg, MIT; see the root `NOTICE`) when the
  channel is turned on and on start while it is on: it downloads
  `imsg-macos.zip` with `downloadVerified`, checks the pinned SHA-256 before
  unpacking, unpacks with `ditto` (signatures kept, nothing re-signed) and
  renames the folder to `<userData>/imessage/imsg/<version>/`, then removes
  other versions. Failures carry a code (`download_failed`,
  `checksum_mismatch`, `extract_failed`, `executable_missing`) and leave no
  partial folder. The release's `imsg-bridge-helper.dylib` needs SIP off
  and is never loaded.
  Once `ready`, the module runs one bridge (`imessage-channel.ts`); it
  stops only on a clear negative (turned off, no handles, imsg missing, a
  check denied, Messages not set up, iMessage signed out) and keeps running
  through a check that answered `unknown`. While iMessage is off the
  Messages AppleScript probe never runs. Handles usually come from pairing:
  `act("start_pairing")` issues a 128-bit 32-character hex code (status
  `pairing`, five minutes, in memory only, locked out after five failed
  inbound attempts) and runs the bridge even with no handles; the
  Settings page shows it as a QR `sms:` link to the Messages account with the
  code in the text. The first one-to-one iMessage carrying the code as a word
  from an unknown handle adds that handle and ends the pairing; the pairing
  text itself is not posted, and the bridge sends the shared post-pairing
  confirmation greeting (`formatChannelPairedGreeting` / `imessage.pairedGreeting`)
  back to that chat before completing pairing. The code arriving from this Mac's own Apple ID (a `from_me` or same-account row) cannot pair; it sets `pairing.sameAppleId` so Settings asks for a separate Apple ID in Messages, which `act("open_messages")` opens (its iMessage settings have no deep link). Turning iMessage off or the code expiring ends it. The bridge restarts when the handles change (the
  stored reply chat and pending card are forgotten in between) and on
  `server.changed` / `server.moved`, which drops the old connection and reconnects.
  Turning iMessage off deletes `state.json`, so turning it on again starts at the
  current end of both Messages and the Chat with no backlog; a quit app that stays on
  catches up on restart. The bridge follows the signed-in Human (`/v0/me`) and
  current server seamlessly: a local server port move updates `serverUrl` in place,
  and switching accounts clears the previous Room cursors and pending card so the
  new Room starts at its current end without replaying history. `imsg-rpc.ts` supervises `imsg rpc`
  (line-delimited JSON-RPC; restarts with 1 s to 30 s backoff, and when a
  send poisons its mutation lane) and keeps one `watch.subscribe` (with
  `attachments: true`), from the
  current tail on the first start and after the stored row later, again
  from `resume_after_rowid` after an overflow. On session start, the bridge
  opens the Human's isolated iMessage Channel Room
  (`POST /v0/tenants/{id}/another-me/channels/imessage`), falling back to
  the primary Another Me Chat when talking to an older TeamHub (404).
  Inbound, rows are handled one
  at a time: only a new (no `type`) one-to-one text or attachment not from me, whose
  sender (or chat identifier) normalizes to an allowed handle and does not match
  this Mac's own signed-in iMessage account or aliases (from Messages account
  checks, `destination_caller_id`, `chats.get` `account_login` /
  `last_addressed_handle`, and `chats.list`), in a chat whose
  service is iMessage (`chats.get`, cached per chat for the process; SMS,
  another or no service is skipped, a failed lookup retries), becomes the person's
  Message in that Room (`POST /v0/rooms/{id}/message-attachment-uploads` for
  up to five non-sticker attachments, then `POST /v0/rooms/{id}/messages`,
  `Idempotency-Key: im:imessage:<guid>`); inline replies carrying
  `thread_originator_guid` or `reply_to_guid` resolve to the referenced Room
  Message via a bounded `messageRefs` (`guid` to TeamHub Message ID) map in
  `state.json` or by matching `reply_to_text` against recent Room Messages
  (`GET /v0/rooms/{id}/messages`) and attach it via native
  `context_message_ids` without modifying the reply body; everything else only
  moves the row cursor. Same-account self-chat is not supported, so outbound
  replies carry no
  prefix and outbound target selection skips self-account chats and handles.
  A network, 5xx or 429 failure retries with the same
  key and holds the cursor; 401 holds it and marks the bridge `signed_out`;
  another refusal is logged and skipped. Outbound, it follows the Channel Room with
  `GET /v0/events?room=<id>:<seq>` (starting at the Room's
  `latest_room_seq` for a new Room, so history is never sent) and sends each
  conversation Message of Another Me as plain
  text (`@linger/service-kit/channel-bridge`: Markdown markers dropped, links as
  `text (url)`, chunks of at most 3000 characters) to the chat the person
  last wrote from, or to the first non-self handle. Available attachments and
  `document` segments on the Message are downloaded from
  `GET /v0/documents/{id}/downloads`; native online Document projections
  (`X-Linger-Document-Projection: true`, falling back to `document` segments on
  older TeamHub) are rendered from Markdown to A4 PDF with a single reused
  offscreen sandboxed partition (falling back to `.txt` if PDF printing fails)
  and named after the Document title so iOS Messages Quick Look opens them
  directly, while explicit uploaded file attachments (including raw `.md` files)
  are staged and sent as-is through `imsg rpc` `send` with `file` (no duplicate
  filename caption bubble); when download or send fails, a fallback text links to the
  Document in Linger. Sends are at most once: the
  event's `room_seq` is stored as in flight first, only a send imsg proves
  never started is retried (five tries; while imsg restarts, sends wait up
  to two minutes without using a try), and an event still in flight after
  a restart is skipped. A pending question card (one or more radio/checkbox
  questions) owned by the person is stepped through one question at a time via
  numbered or free-text ("Other") replies, and pending approval cards
  (`runtime_permission`, `connector_write`, `agent_change`, `room_creation`)
  accept `1` (approve) or `2` (deny) before submitting `POST /v0/decisions/{id}`;
  a 409 says the prompt changed, another refusal falls back to Linger (omitting
  unreachable `localhost` URLs), non-1/2 replies on approval cards pass through
  as ordinary Messages, and `card.changed` with a newer version, or a newer
  Decision Card from Another Me, forgets the card (ordinary follow-up text
  Messages keep the active card armed). Cards requiring OAuth, API keys, or
  macOS permissions prompt the person to review them in Linger. The bridge's own
  words (reply hints, these links, the 409 notice) come from `imessage.messages.ts`
  in the Web Settings language (`config.language`, defaulting to English until
  explicitly set). Cursors and the pending card live in
  `<userData>/imessage/state.json` (0600; a damaged file starts empty).
  Signed out (401 or `session.expired`) it probes `/v0/me` every 30 s;
  without an Another Me it checks every 60 s; an unexpected failure is
  logged as `imessage.bridge_failed`, shown as `error` and retried. Calls use the window
  session's cookie, read fresh each time; logs carry no message text,
  cookies or full handles. Turning iMessage on on two Macs signed in to the
  same Apple ID makes both reply to every text; this is not detected.
- `src/main/computer-credential.ts`: the Gateway credential in
  `<userData>/computer/credential.json` (0600).
- Installs from before the product was renamed Linger move once on start.
  `index.ts` renames the packaged app's data folder from `<appData>/Simplex`
  to `<appData>/Linger` before `app.setPath("userData")`. A `Linger` folder
  that already holds `computer/credential.json` wins and the old folder stays
  (logged as `desktop.legacy_user_data_kept`); one without a credential is set
  aside as `Linger.before-move-<time>`, so the Computer keeps its identity.
  LocalServer runs `installer.js --migrate` when an instance record still
  carries a `simplex-` project name, in the default home and in the home
  `desktop/local-server.json` names when the person chose another install
  location, before it resumes
  (`packages/local-installation/src/legacy-migration.ts`). Instances the
  installer left unconverted are logged as
  `local_server.legacy_instance_skipped` with their home and reason and do
  not hold the app back; only when `desktop` in the home in use stayed
  unconverted, or the installer could not run there, LocalServer enters the
  failed state with that reason, and Retry runs the migration again. There is
  no downgrade path: an older build reads neither the converted instances nor
  the moved data folder. The bundle ID and
  Windows AppUserModelID are `com.simplexai.linger.desktop.preview`. On
  Windows, `markStartMenuShortcut` (`src/main/start-menu-shortcut.ts`) updates
  `Linger.lnk` only when `LINGER_DESKTOP_USER_DATA` is unset and the shortcut
  already targets the current executable (after canonicalizing both absolute
  paths); write failures log a warning without aborting startup. On Linux,
  `app.setDesktopName("linger.desktop")` runs before `ready`, and packaged
  builds call `ensureLinuxDesktopEntry` (`src/main/linux-desktop-entry.ts`) to
  atomically write/refresh `$XDG_DATA_HOME/applications/linger.desktop`
  (falling back to `~/.local/share/applications/linger.desktop` when unset or
  relative) with freedesktop-escaped `TryExec`/`Exec`, `Icon` (when
  `resources/icon.png` exists), and `StartupWMClass=linger` (matching
  `setDesktopName`). It skips isolated
  dev/test sessions (`LINGER_DESKTOP_USER_DATA`, `LINGER_HOME`,
  `LINGER_BRIDGE_STATE_DIR`, `LINGER_CHECKOUT`, `LINGER_COMPUTER_DAEMON`, or
  `LINGER_ALLOW_LOOPBACK_TEST_FEED=1`), leaves symlinks untouched, skips
  rewrites when unchanged, and logs write errors without aborting startup. The
  Windows setup installs into `%LOCALAPPDATA%\Programs\Linger`; on upgrade it
  closes and removes `%LOCALAPPDATA%\Programs\Simplex` and moves the
  "Open at login" Run value from `ai.simplex.desktop.preview` to the new id.
  The uninstaller (per-user, like the setup) first runs
  `Linger.exe --quit --keep-services`, which a running Linger obeys without
  asking (skipping its own `--stop`; releases before `--keep-services` still
  match `--quit`), then the bundled
  `installer.js --instance desktop --stop` under `ELECTRON_RUN_AS_NODE`. That
  stops the installation manager the desktop started (cancelling a running
  job) and the `desktop` instance's services in the default home and in the
  location `desktop/local-server.json` names; services already stopped are
  left alone and it gives up after about two minutes. When the stop fails,
  the uninstaller offers Retry; Cancel (the default when silent) ends it with
  exit code 1 before anything is removed, so the uninstall can be run again.
  The stop helper records its latest outcome in `<active home>/installer/stop-latest.json`
  and retains the first failure in `stop-first-failure.json`. These bounded
  records contain only allowlisted failure stages, codes and service names,
  never error text or paths; a successful retry keeps the first failure.
  It keeps `%APPDATA%\Linger` and the Linger home with all their data; a
  later install starts the services again (resume, or setup's Install).
  Manual setup over an installed release stops it the same way with a full
  `--stop` before replacing files (as does the uninstaller), using setup's own
  `installer.js`, copied to the plugins folder, on the old `Linger.exe`: an
  earlier release's script may not stop its services (0.1.2's left TeamHub, web
  and node-services running on Windows). Self-updates (`/update`) skip that
  initial full `--stop` after `Linger.exe --quit --keep-services` so warm external-Node services
  stay running for the new version's in-place resume; if `Linger.exe` remains
  locked after waiting (for example upgrading from an earlier release whose
  services ran on `Linger.exe`), `StopLinger` falls back once to `--stop` before
  `CloseLinger` prompts. Each install writes `resources\stops-services`; a
  release without it would start on `--quit`, so setup skips `--quit` and runs
  `--stop` directly (CloseLinger asks the person to quit a running app). Retry
  in that prompt always forces a full `--stop` again. Nothing running: the stop
  finds nothing and setup goes on. The
  stop also asks the pinned localmodels kit, when that kit is installed in the
  home, to unload every model its model library loaded (`library status`,
  then `library cancel` for each `loading` model, `library status` every
  500 ms for up to 10 s until none is loading, and `library unload` for each
  model the last read shows `loaded`; a model still loading then is a stop
  failure), to retire any legacy foundations controller under
  `runtime/model-services` via its authenticated loopback `/v1/controller/stop`
  endpoint (`model-gateway.ts`), to run `stack down` best-effort when legacy
  `stacks/*.run.json` or `runs/*.run.json` records remain, and to remove legacy
  model gateway
  descriptor/state files (without scanning or signalling orphaned pre-direct-Pi
  Bifrost processes); it downloads nothing, and Linger does not signal external
  tool PIDs itself. Every stop
  command runs even when an
  earlier command fails. A present tool kit that fails verification makes
  the stop fail, so the uninstaller retains the application for repair and
  retry.
  On Windows the tool cannot prove and end a controller from a kit that has
  no stop command.
  An explicit Quit (the tray, the app menu, the Dock, closing without a
  tray, or `Linger.exe --quit`) hides the window and closes any floating voice window right away
  (`WindowManager.prepareQuit()`, which also blocks `show()` while quitting),
  stops local models via `LocalServer.stopLocalModelsOnQuit(computerDaemon.stateDirectory(), { requestedAt })`
  before `ModuleHost.stop("quit")` terminates `ComputerDaemon` (forwarding the
  effective V2 `appVersion` — falling back to Shell `VERSION` — as
  `LINGER_APP_VERSION` across `#daemonEnv()`, `#inspectEnv()`, and quit so
  `stopLocalmodelsWithDaemon` resolves each home's verified
  `<home>/tools/localmodels/active.json` once under the same version/platform
  gate with `retireStale: false`, first stopping
  any background local-model download and cancelling any active Setup install
  job so in-flight `localmodels prepare` releases `daemon-localmodels.lock`,
  then calling the live Daemon's owner-only `POST /localmodels/stop` under a
  15 s budget, falling back automatically to stateless
  `linger-computer-daemon localmodels stop` when the Daemon is unreachable or
  during pre-enrollment Setup, and skipping when
  `<active home>/installer/stop-completed.json` already records a full clean
  stop including local models since quit began), stops all modules in
  `ModuleHost.stop("quit")` (`ComputerDaemon` and `WindowManager`), and then
  runs `LocalServer.stopLocalServicesOnQuit({ requestedAt })` outside
  `ModuleHost`'s 5 s module timeout. It waits briefly for any aborted
  `--resume` / fast-ready reconcile child to exit (`SIGTERM` with `SIGKILL`
  escalation), then runs
  `installer.js --home <default home> [--extra-home <custom>] [--requested-at <epoch-ms>] --stop [--skip-localmodels] --instance desktop`
  under `ELECTRON_RUN_AS_NODE` with output in `<active home>/installer/quit-stop.log`
  (skipping the spawn if `<active home>/installer/stop-completed.json` already
  records a clean stop covering every target home — and local models too when
  `--skip-localmodels` is omitted — since quit began, so a preserved older
  Windows `Uninstall Linger.exe` that sends bare `--quit` and runs its own
  `--stop` never races or outruns its 10 s lock-wait loop) to stop the
  installation manager and native services (`teamhub`, `livekit`,
  `node-services`, `web`, `postgres`), omitting `--skip-localmodels` when
  `stopLocalModelsOnQuit()` failed for any home so local models still stop
  after the installer manager exits. Desktop waits up to `QUIT_STOP_WAIT_MS`
  (20 s) so processes and ports release cleanly before `app.exit(0)`, detaching
  only if teardown exceeds that budget. It runs only when
  `desktop/local-server.json` names an installation or an install is active. On
  the next launch, cold `--resume` waits boundedly on `INSTANCE_BUSY` if a
  detached `--stop` is still finishing and brings services back up while
  `ComputerDaemon` restores local models in-place on startup.
  Closing the main window still hides to the tray for warm reopen without
  stopping services. A quit for an update or a relaunch, and the
  `--quit --keep-services` of setup or the uninstaller, pass
  `reason = "update"` and skip this: manual setup and the uninstaller stop
  services and local models themselves right after `--quit --keep-services`,
  whereas `/update` leaves them warm for in-place resume unless the
  wait-expiry fallback or Retry forces `--stop`.
- `src/main/legacy-migration.ts`: on start, stops a bridge an older version
  left running and moves its credential and the Desktop 0.16 daemon identity
  into the daemon layout, so the computer keeps its id.
  `src/main/legacy-bridge.ts` keeps only the old bridge paths and the socket
  handshake that this needs; the bridge itself was deleted.
- `scripts/build-daemon.mjs`: cross-compiles the daemon, stamped with the
  `apps/computer` release the Gateway checks, and the Windows Desktop TeamHub
  CLI launcher (`cmd/linger-teamhub-launcher`) to `dist/teamhub-cli/teamhub.exe`.
- `scripts/stage-computer-tools.mjs`: stages the browser and computer-control
  tools (with `@earendil-works/pi-coding-agent`'s `createMcpExtension` bundled
  beside `jiti`, `@playwright/mcp`, `quickjs-wasi`, and Cua drivers) and their
  Node.js for each daemon target into `dist/computer-tools/<target>/` with the
  root `scripts/computer-tool-bundle.mjs`; `packaging/computer_tools.py` puts
  them in `resources/cli/` and `resources/runtime/` and checks every package
  for them (see [Computer Tools](../../docs/desktop-release.md#computer-tools)).
  On Windows, `packaging/win/package.py` also stages a pinned portable PowerShell
  7 LTS runtime (`PowerShell-7.6.10-win-x64.zip`, verified by SHA-256 and
  reused from `~/.cache/linger-desktop` or `PWSH_MIRROR`) into
  `resources/runtime/pwsh/` and a pinned PortableGit runtime
  (`PortableGit-2.56.0.4-64-bit.7z.exe`, verified by SHA-256 and reused from
  `~/.cache/linger-desktop` or `GIT_BASH_MIRROR`, with GUI/doc files pruned)
  into `resources/runtime/git-bash/`; the Daemon appends those directories to
  the end of Windows Runtime `PATH` (and sets `MSYS_NO_PATHCONV=1`) so Agents
  resolve `pwsh.exe` and `bash.exe` without overriding user installs or system
  DLLs.
  `scripts/build-native-runtime.mjs` pins that shared `resources/runtime/bin/node(.exe)`
  digest in `manifest.json` (`node.shared: true`) instead of duplicating Node.js
  inside `dist/installer/native/runtime-<target>/`, and `packaging/mac/package.py`
  refreshes the digest after signing.

## Important Conventions

- Brand artwork lives in `apps/assets/logo`. Its exporter synchronizes desktop
  resources; macOS tray assets contain only the monochrome L and dot, while
  other platforms use the full-color dark tile with runtime status badges.

- Business logic stays in the main process or the backend. The daemon only
  executes Runner commands.
- The gateway credential lives only in the credential file and the daemon's
  environment, never in `config.json` or logs. Never log cookies, credentials
  or channel bodies.
- Every IPC handler checks that the sender frame is on the configured server
  origin and validates input with zod. The SPA cannot change the server URL.
  `localModelsStorage` (`src/main/local-models-storage.ts`, exposed on
  `window.lingerDesktop.localModelsStorage`) additionally requires the main
  window's `mainFrame`. Its root is `<base_dir>/models`, where `base_dir` is
  the `LINGER_LOCALMODELS_BASE_DIR` of the environment the Computer daemon
  launches with (`ComputerDaemonModule.localmodelsBaseDirectory()`), never
  renderer input. It canonicalizes with `realpath` to enforce strict
  containment, passes only the root itself to `shell.openPath`, reveals every
  file or directory below it with `shell.showItemInFolder` (a macOS `.app`
  bundle is never launched), and reports a headless Linux session or a
  failing `xdg-open` as `OPEN_FAILED`.
- `artifactFolders` (`src/main/artifact-folders.ts`, exposed on
  `window.lingerDesktop.artifactFolders`) also requires the trusted main window
  `mainFrame` and caches downloaded publication-group ZIP archives strictly
  under `<userData>/artifact-folders/<publicationGroupId>/` (never accepting a
  filesystem path or URL from the renderer). It fetches `/archive.zip` from the
  configured `serverUrl` via the window session, enforces zip-slip, symlink,
  count (`<= 64`), single-file (`<= 50 MiB`), and total-size (`<= 512 MiB`)
  limits during extraction, cancels in-flight fetches on `DesktopIpcModule.stop()`,
  reveals macOS executable package extensions / `Contents/Info.plist` folders
  in Finder via `shell.showItemInFolder` instead of `shell.openPath`, and
  provides `downloadZip` / `revealZip` to save archives atomically without
  clobbering under the user's Downloads directory and reveal or transparently
  re-download them if moved or deleted.
- `artifactFiles` (`src/main/artifact-files.ts`, exposed on
  `window.lingerDesktop.artifactFiles`) shares the same trusted main-frame IPC
  guard and manages single-file `openWithDefaultApp`, `downloadFile`, and
  `revealInFolder`. Immutable versions cache privately (`0o600`) under
  `<userData>/artifact-files/v-<versionId>/`, while mutable unversioned
  documents always re-fetch fresh from `/v0/documents/{documentId}/downloads`.
  User downloads are placed atomically without clobbering in the OS Downloads
  directory (`placeFileWithoutClobber`). Direct launches via `shell.openPath`
  (or Linux `xdg-open`) enforce the canonical `@linger/service-kit/executable-artifact`
  blocklist against request metadata, server `Content-Type` /
  `Content-Disposition` headers, and final on-disk filenames.
- `context-menu.ts` (`src/main/context-menu.ts`) attaches a localized native
  Electron `context-menu` handler to the main content view (providing Copy
  Image, Save Image As…, Copy Link Address, and standard text edit items while
  yielding automatically to renderer `preventDefault()` custom menus).
- Keep Electron imports out of files with unit tests; inject Electron APIs.

## Local Full Stack

1. In the repository root, start everything with `pnpm dev` against your
   PostgreSQL (the Web dev server on `http://127.0.0.1:3000`, TeamHub, the
   Agent Service and the rest), or with `docker compose up --build`.
2. Install the DMG from `packaging/mac/package.py` (or run
   `pnpm --filter @linger/desktop start`) and enter
   `http://127.0.0.1:3000` as the server address during setup. That is the
   only value the user enters; enrollment returns the rest.
3. With the default local configuration the computer connects to the Agent
   Service at `ws://127.0.0.1:4319/v1/runner-gateway` and the bundled teamhub
   CLI talks to `TEAMHUB_BASE_URL`. When these services are not reachable from
   the computer at those addresses (another host, a tunnel), set
   `AGENT_RUNNER_PUBLIC_GATEWAY_URL` and `TEAMHUB_CLI_BASE_URL` to origins the
   computer can reach.
4. The computer needs Codex or Claude Code installed and signed in; the
   daemon finds them through the login shell PATH (`src/main/shell-env.ts`
   probes `-ilc` and `-lc` concurrently, returns as soon as `-ilc` succeeds with
   a valid `PATH` while cleaning up `-lc`'s `fnm_multishells` probe symlink in
   the background, and falls back to `-lc` when `-ilc` fails). On Windows, the teamhub CLI
   runs through the native `dist/teamhub-cli/teamhub.exe` launcher (preferring
   `resources/runtime/bin/node.exe`, then `Linger.exe` with
   `ELECTRON_RUN_AS_NODE=1`, then `LINGER_NODE` or `node` on PATH from source)
   so arguments pass directly without `cmd.exe`. On macOS, Linux, Git Bash, and
   WSL, the POSIX `teamhub` launcher (`scripts/teamhub.sh`) runs it on the
   app's own Node (`ELECTRON_RUN_AS_NODE`) in packaged builds and on
   `LINGER_NODE` or `node` in PATH from source, using `wslpath` and `WSLENV`
   when WSL starts the Windows executable so the script path,
   `ELECTRON_RUN_AS_NODE`, `WSL_DISTRO_NAME`, and any non-empty `TEAMHUB_CONFIG`
   (translated from a Linux path with `wslpath -w`) and `TEAMHUB_PROFILE` reach
   that process correctly.
   The CLI translates absolute Linux paths for local attachments, input files
   and Document file outputs using the invoking WSL distribution. Message text
   and remote paths stay unchanged. The same local file checks apply to the
   translated path.

## Source Package and Release

Read [Packaging Details](../../docs/desktop-release.md#packaging-details) before
changing `build.mjs`, `packaging/`, `distribution/`, the source package, or the
bundled native PostgreSQL, voice tools, TeamHub, or services, and before
building a package.

## Development Environment

- `LINGER_SERVER_URL`: initial server origin.
- `LINGER_CHECKOUT`: a linger checkout that local installs use instead of
  the source package; the setup page does not show it. Keys come from the
  instance's `user.env` there too: the checkout's `.env` is not read.
- `LINGER_DESKTOP_USER_DATA`: separate user data directory.
- `LINGER_LOCAL_SPEECH`: `on` (default) shows and runs local speech; the
  installer passes it to the services. Set `LINGER_LOCAL_SPEECH=off` in the
  app's environment to hide and disable local speech (for example
  `LINGER_LOCAL_SPEECH=off /Applications/Linger.app/Contents/MacOS/Linger`).
- `LINGER_COMPUTER_DAEMON`: daemon executable to run instead of the bundled
  one (`resources/computer/` when packaged, `dist/computer/` from source).
- `LINGER_BRIDGE_STATE_DIR`: where an older version's bridge kept its state,
  for the one-time migration.
- `LINGER_CODEX_PATH`, `LINGER_CLAUDE_PATH`, `LINGER_PI_PATH`, and
  `LINGER_ANTIGRAVITY_PATH`: absolute
  runtime paths for the daemon config. Other `LINGER_*` and `ELECTRON_*`
  variables do not reach the daemon. The config's
  `runtimeEnvironment` (the local server's runtime: these paths plus
  `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `PI_CODING_AGENT_DIR`) replaces them,
  names compared case-insensitively for Windows. Its four
  `LINGER_LOCALMODELS_*` paths become the daemon config's `local_models`
  section, which the daemon's model library runs. Every `--resume` reports
  the runtime again; a change updates `runtimeEnvironment` and restarts the
  daemon once its tasks end (`computer.runtime`), so an install from before
  the daemon knew the tool gains it. Non-local installs (BYOK / subscription)
  skip downloading a missing `localmodels` kit during setup and resume; when
  `--resume` omits `LINGER_LOCALMODELS_*` on a shell upgrade because the newly
  pinned kit is not yet staged, `#adoptRuntime` preserves existing verified
  `LINGER_LOCALMODELS_*` paths on disk instead of wiping them (avoiding an
  intermediate disabled daemon restart and offline kit loss). Once Ready (or
  post-fast-ready reconcile) completes without an installer-verified
  `LINGER_LOCALMODELS_*` tool (including when `#adoptRuntime` preserved paths
  from prior config across a missing or corrupted target kit),
  `LocalServerModule` stages or repairs the effective kit asynchronously via
  `ensureLocalmodelsTool` (aborting on `stopLocalModelsOnQuit`, `stop`, `#reset`,
  `server.changed`, `suspendRecovery`, `blockForManualRecovery`, and a new
  `#install`), merges its four paths into `runtimeEnvironment` when they changed
  or `ensureLocalmodelsTool` modified files on disk (`changed: true`), logs
  `local_server.background_tool_ready` (with `sha256`, `origin`, `version`,
  `reason`, `retiredStale`, optional `repaired`, and `ms`, or
  `local_server.background_tool_failed` on error without leaving Ready), and
  emits `computer.runtime`. Local model startup restore runs inside
  the Go Computer Daemon itself and republishes snapshots and the Pi model
  catalog in-place without restarting the daemon.
- `LINGER_BUNDLED_LOCALMODELS_KIT_DIR`: optional packaging-time directory
  holding `<target>.tgz` (and `runtimes/<target>.tgz` when `localmodelsTool`
  pins `pythonRuntime` for `npm-package-v2`) matching `distribution/<target>.json`'s
  `localmodelsTool` byte size and SHA-256; when set, `build.mjs` and
  `scripts/ci/desktop-release.sh` fail closed on missing, linked, or mismatched
  archives and stage them as `dist/installer/bundled-localmodels-kit.tgz` (and
  `bundled-localmodels-runtime.tgz`) beside `distribution.json`. Before checking,
  `desktop-release.sh build` runs `fetch-kit <target>`, which downloads any
  missing or mismatched kit/runtime archive from `localmodelsTool.url` (and
  `pythonRuntime.url`, then their mirrors) and verifies it the same way. The
  Desktop Release workflow sets the directory for every build (cached by
  `.github/actions/desktop-build`), so released packages carry the kit and
  setup never downloads it; when unset, any stale copy is removed.
- `LINGER_LOCALMODELS_DEV_PYTHON`, `LINGER_LOCALMODELS_DEV_MODULE_DIR`:
  absolute Python and module directory for running a local `localmodels`
  checkout in setup and the Desktop Computer without fetching the
  published kit. Both variables also configure `ComputerDaemonModule`'s
  `local_models` block directly (preserving custom install state/model paths
  when present, or deriving them under `LINGER_HOME`), so connecting Desktop to
  `pnpm dev` via `LINGER_SERVER_URL` works without setup and Python
  edits apply on the next call. `LOCALMODELS_DEBUG` (`simulate` or `tiny`) or
  `~/.config/localmodels/debug.json` enables fast local-model testing in both
  source and packaged builds.
- Without a display, run with `--ozone-platform=headless --disable-gpu`. The
  tray and native menus are skipped in that mode; use Xvfb to check them.

## V2 Modular Incremental Updates

- Desktop supports V2 2+1 split-bundle updates (`web` + `backend` + shared
  `node-native-deps`) alongside full Shell updates, managed by
  `BundleStoreModule` (`bundle-store.ts`), `BundleUpdaterModule`
  (`bundle-updater.ts`), `ReleaseOrchestratorModule` (`release-orchestrator.ts`),
  and `HealthWatchdogModule` (`health-watchdog.ts`).
- `BundleStoreModule` owns `<LINGER_HOME>/{state,releases,store,infra,downloads}`:
  content-addressed extraction via `extractArchiveFallback` (streaming zstd+tar
  with path-traversal and symlink/hardlink escape checks) and `renameRetrying`,
  crash-safe pointers (`current.json`, `pending.json`, `previous.json`,
  `denylist.json`), shell-baseline cold-start seeding (`ensureSeeded`, which
  never imports a denylisted version), and reference-counted GC. Post-commit
  rollback (`rollbackToPrevious`) restores a distinct non-denylisted
  `previous.json` into `current.json` and clears `previous.json`, or removes
  `current.json` and any unusable/corrupt `previous.json` before clearing
  `pending.json` so cold start falls back to the Shell baseline instead of
  booting a denylisted release; stale `previous.json` is also cleared on
  no-current commits and pre-commit failures. On startup, `BundleStore.start()`
  preserves both `state/pending.json` and `state/upgrade-write-fence` whenever
  a valid pending pointer exists (and when no pending pointer exists,
  reconciles any corrupt or denylisted `rollbackSafe !== false` `current.json`
  before `ensureSeeded()`, while preserving `rollbackSafe: false` pinning;
  `resolveColdStartDaemonLaunch()` applies the same corrupt-pointer, denylist,
  and `rollbackSafe` rules before `host.start()`); `ReleaseOrchestrator.recoverInterruptedPending()` runs via
  `LocalServer.beforeResume` before local services resume to stop fenced
  services, ensure private PostgreSQL is running (`LocalServer.startDatabase()`
  via `--start-database`) without starting application services, run atomic DB
  restore if `dbBackupFile` was recorded, denylist the interrupted release,
  restart `current`, clear the fence, and delete `pending.json`.
- `BundleUpdaterModule` polls signed Schema 3 `app-manifest.json` feeds (via
  `configuredUpdateFeedUrl` in `config.ts`; on GitHub Releases, `stable` maps
  to `releases/latest/download/` while `beta`/`canary` keep
  `releases/download/channel-<channel>/` in `update-manifest.ts`) with bounded
  request/idle timeouts and `stop()` cancellation (capturing `generation` and
  `stopSignal` before initial awaits and threading `stopSignal` through
  manifest/mirror/artifact fetches), enforcing rollout buckets, anti-downgrade,
  denylist, and `minShellVersion` / `compatIndex` gates. In local-server mode,
  `BundleUpdaterModule` (`shouldManageUpdates()`) is the single update decision
  source: `UpdaterModule` skips its independent background `manifest.json`
  timer (`isManagedByBundleUpdater`) so compatible installs take only 2+1
  hot-updates; when `shellVersion < minShellVersion` (and no `compatIndex`
  fallback applies), `onShellUpgradeRequired` delegates to
  `UpdaterModule.applyVerifiedShell(manifest.shell)` (deriving the download
  page URL from the shell package's release tag) or `UpdaterModule.check()`,
  and 404 on `stable` falls back via `onManifestMissing` to
  `UpdaterModule.check()` (holding `checking` across both delegated callbacks so
  manual checks never flash transient `idle` or premature `download-shell`, and
  surfacing delegated check failures back for 5-minute retry backoff).
  `update-state.ts` merges Shell (including `failed`), BundleUpdater (`staged`
  bridged as `checking` during async `onBundleStaged` handoff and
  `shell-required` included), and Orchestrator states once and routes both
  `checkDesktopUpdates()` and `installDesktopUpdate()` for `DesktopIpcModule`
  and `TrayModule` (opening the Shell release page when `shell-required` is
  active without a staged Shell installer). `about-panel.ts`
  syncs macOS `app.setAboutPanelOptions()` with the active effective app
  version on cold start, `release.committed`, and `release.rolled_back`.
- `ReleaseOrchestratorModule` serializes `applyStaged()` with a synchronous
  in-flight guard (deferring any newer `bundle.staged` version that arrives
  during `applyStaged()` and replaying `onBundleStaged()` once the transition
  settles), cancels any active post-commit `HealthWatchdog` observation
  window on entering `"applying"`, records a one-time `completedUpdate` notice
  across the post-commit renderer reload (exposed via `IPC.updateInfo`,
  filtered/cleared via `IPC.updateMarkChangelogSeen`, and cleared on rollback),
  treats `node-native-deps`-only updates as
  backend restarts, suspends `LocalServer` auto-recovery during
  transitions/rollbacks (`LocalServer.suspendRecovery()` also awaits bounded
  completion of any in-flight `#activeResume`/`#activeReconcile` child before
  yielding), guards `rollbackSafe: false` backend upgrades with
  `stopServices` -> `pg_dump` (`v2-db-backup.ts`) -> `upgrade-write-fence`,
  switches services via `LocalServer.switchRelease(release.appVersion)` so
  process leases carry `release.appVersion`, and verifies probes
  (`buildV2HealthProbes`, including `verifyServiceProcess` and
  `LocalServer.verifyLocalIdentity()` HMAC proof). During explicit Quit,
  `quit()` prompts if `isTransitioning()` is true, and `before-quit` awaits
  `ReleaseOrchestrator.prepareShutdown()` before `ModuleHost.stop()` and
  `LocalServer.stopLocalServicesOnQuit()`: active `waitForHealthy`/backup steps
  abort via a shutdown `AbortSignal` without rolling back or denylisting healthy
  releases (`rollbackSafe: true` clears `pending.json`; `rollbackSafe: false`
  marks `abortedByShutdown: true` on `pending.json` so next startup restores the
  DB without denylisting), while an already-running `restoreDatabase` finishes
  before PostgreSQL stops. Pre-commit rollback validates
  the backup first via `pg_restore --list`, then streams schema reset +
  `pg_restore --no-owner --no-privileges --file -` into one atomic
  `psql --single-transaction --set=ON_ERROR_STOP=1 --no-psqlrc` transaction
  (under `LC_MESSAGES=C`, unpiping and terminating `psql` before closing stdin
  on any `pg_restore` failure so schemas are never dropped on restore errors).
  When `dbRestoreFailed && !rollbackSafe`, rollback fails closed: it skips
  restarting older services, preserves `upgrade-write-fence` and `pending.json`
  on disk, invokes `onManualRecoveryBlocked` (`LocalServer.blockForManualRecovery`,
  blocking watch/unreachable/retry auto-resume and showing `showStartFailed`)
  while `suspendAutoRecovery` is still held, and rejects `beforeResume()` on
  startup recovery. Rollback outcomes and failed service log tails are recorded
  in `state/rollback-history.jsonl` (`v2-rollback-history.ts`). Post-commit
  observation runs periodic health probes (recording each failed probe name
  individually per poll) and consumes `computer.failed` /
  `local-server.unreachable` via `HealthWatchdogModule.recordCrash()`.
- `ChangelogClient` (`src/main/changelog.ts`) reads structured bilingual
  `changelog.json` feeds (`changelogFeedUrls` and `isAllowedUpdateFeedUrl` in
  `update-manifest.ts`, sharing `allowLoopbackUpdateFeed` from `config.ts`)
  over the proxy-aware `outboundFetch` with bounded response reads (512 KiB
  cap) and post-redirect scheme validation, caches to
  `<userData>/changelog-cache.json`, and falls back offline to whichever of the
  disk cache or build-time `__BUNDLED_CHANGELOG__` snapshot
  (`scripts/build-steps.mjs`, built from `docs/changelog/releases.json`) holds
  the newer release. `DesktopIpcModule` exposes
  `window.lingerDesktop.update.getChangelog()` and `markChangelogSeen(version)`
  and persists `lastSeenChangelogVersion` in `config.json` (returned on
  `update.getInfo()`).
