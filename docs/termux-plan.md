# Native Termux Bridge

**Experimental, phases 0–2 and local interactive terminals.** The phone hosts the project and Bridge; a model
provider is still required. No root, PRoot, VPN or laptop is needed at runtime.
This is not a Linux ARM64 build. Use the Termux installer, not `install.sh`.

## Install on an ARM64 phone

In native Termux install the prerequisites: `pkg install nodejs-lts git tar coreutils curl`.
Use a consistent set of Termux libraries; the installer checks Node's built-in
SQLite and never runs a package upgrade. No npm, compiler or Bun is needed on
the phone. Check the source of the installer before running it.

**Offline:** extract the `nightly-bridge-termux-arm64` CI artifact or put the
three files from a trusted build in the same directory. Keep the `.tar.gz`
intact. From that directory:

```sh
sha256sum -c SHA256SUMS --ignore-missing
sh install-termux.sh --from-dir .
```

**Online:** only for releases that already include `install-termux.sh`,
`codeaw-bridge-termux-arm64.tar.gz` and `SHA256SUMS`. The installer defaults
to nightly. Use `latest` for stable or specify the same `vX.Y.Z` tag in the
installer URL and `--version`. A checksum mismatch during a nightly upload
leaves the current command unchanged; wait for the upload to finish and retry.

```sh
curl -fsSL https://github.com/AvianJay/codeaw/releases/download/nightly/install-termux.sh | sh
curl -fsSL https://github.com/AvianJay/codeaw/releases/latest/download/install-termux.sh | sh -s -- --version latest
```

**Existing manual MVP:** the installer refuses to overwrite an unmanaged
`$PREFIX/bin/codeaw-bridge`. Install alongside it using a separate launcher:

```sh
sh install-termux.sh --from-dir . --bin-dir "$HOME/.local/bin"
~/.local/bin/codeaw-bridge start
```

Use that same `--bin-dir` for updates and rollback, and the full command path
for start, status, pair and stop. Both launchers default to the same state;
do not start both. Use a separate `CODEAW_HOME` for isolated testing.

**Upgrade or roll back:** rerun the installer for an update. To switch back,
run `sh install-termux.sh --rollback` without `--version` or `--from-dir`.
Stop the running Bridge and start it again to pick up the selected version.
Installation and rollback do not restart a process, migrate data or revert
changes to `~/.codeaw`. Back up state before a version with schema changes.
Only the previous distinct version is selected by rollback. Older directories
are retained so running processes do not lose their files.

## Start and pair

1. In Termux, run `codeaw-bridge start` if a launcher is installed, otherwise
   `node dist/index.js start` in the staged directory. Leave the session open.
2. In Codeaw, add a computer. On Android select **使用本機 Termux**, or enter
   `ws://127.0.0.1:7860/acp` manually. Use the port shown by the CLI if different.
   Enter the single-use code displayed by Termux. It expires in five minutes.
   For a new code run `codeaw-bridge pair` in a second session.
3. Configure a provider in **設定 → 夥伴**. Choose an endpoint the phone can
   reach without the laptop. A laptop's localhost is not the phone's localhost.
   Keep keys and pairing codes out of command lines, screenshots and logs.
4. Put projects in `~/projects` and select a project when opening a conversation.
   Normal commands require approval in the default ask mode. The shell is not a
   sandbox: it has Termux's permissions. Keep Bridge data (`~/.codeaw`) private.
5. Stop with Ctrl-C or `codeaw-bridge stop`. If Android reclaims the process,
   start it again with the same home and port. Check interrupted work before
   retrying. `restart` reloads config; it does not reload updated JavaScript.

Only foreground use and loopback are supported by default, with optional opt-in
`termux-services` (`runit`), Termux:Boot autostart, and npm/uv ACP agent installation:
- `codeaw-bridge agents list|install <id>|update` (or **設定 → Agent 安裝與設定工具** in the app) installs npm/uvx ACP adapters and custom npm ACP packages into private `~/.codeaw/agents/`.
- `codeaw-bridge service install|uninstall|start|stop|restart|status|logs` manages a `termux-services` (`runit`) service (requires `pkg install termux-services`).
- `codeaw-bridge autostart install|uninstall|status` manages `~/.termux/boot/codeaw-bridge.sh` for Termux:Boot.
- In-app **設定 → Termux 環境與服務** provides one-tap controls for runit service, `termux-wake-lock`, Termux:Boot autostart, `terminal.tmux`, and allowlisted Termux `pkg install` utilities.
The CLI still rejects network binds, shared storage for configuration and workspaces, and desktop-only commands.

## Interactive terminal

Open **終端機** from the home screen, a chat or a project folder. Each tab
starts a separate interactive Bash in an allowed directory. These are **your
own direct commands**, not Companion tool calls: they run without an approval
dialog and have the full permissions of the Termux account. Only pair devices
you trust. You do not need a model provider to use the terminal.

Ctrl-C interrupts the foreground job. Leaving the page or reconnecting the
app restores the tab and recent output while the Bridge is running. Closing
the tab, revoking the pairing or stopping the Bridge ends the session. Save
your work first. This mode does not promise persistence after an Android
process kill. An older JS-only installation has no helper: install the new
package and fully stop/start the Bridge, not just `restart`.

## Developer build and verification

Use a **clean** checkout with Node 24 and Android NDK 28.2.13676358. Point
`ANDROID_NDK_HOME` at that NDK or install it under `$ANDROID_HOME/ndk/`.
The build host cross-compiles the helper; the phone needs no compiler. In `bridge/`:

```sh
npm ci --ignore-scripts
npm run build:termux
npm test -- test/termux.test.ts test/termux-pty.test.ts  # Linux relay tests need cc and libutil
node --test ../scripts/install-termux.test.mjs  # Linux, GNU tar and coreutils
```

`bridge/dist/termux/` contains the installer, archive and checksums. The
builder embeds `scripts/install-termux.mjs` in the shell script; do not run
that source module directly. CI stamps the target and version before building.
Local development builds normally have build number zero.

On the phone, the launcher prints a short version ID during installation.
From the matching directory under `~/.local/share/codeaw-bridge-termux/versions/`
run `node scripts/termux-smoke.mjs`. It uses a
disposable home, a local model fixture and an ACP test executable. It deliberately
terminates **its own** test Bridge during an in-flight request, then verifies
recovery. No real provider credentials or app pairing are needed.

**Device results, 2026-12-29:** ARM64 Android 13, Termux 0.118.3, Node 24.24.0,
SQLite 3.55.0 and Git 2.98.0. The smoke passed under the Termux app UID via
ADB `run-as` using Termux Bash. The installed launcher passed start, reload,
status and stop checks. A separate Android debug harness using Codeaw's
`pairWithBridge` and `BridgeClient` paired over loopback, streamed a fixture
turn, reconnected after a full Bridge process restart and verified chat replay
and run identity. The device was dozing. This was not a manual UI test, a
screen-off/resume endurance test, an external agent or a live model call.

## Architecture

Run the existing `bridge/dist/index.js` under Termux's `nodejs-lts`. Keep
`BridgeRuntime`, `startBridge`, the ACP protocol, pairing and the SQLite ledger.
Do not fork the server or map Android to Linux ARM64: `install.sh` selects
glibc/musl builds, while native Termux uses Android's Bionic. The upstream
`termux/termux-packages` recipe `packages/nodejs-lts/build.sh` targets Android
and links SQLite. Verify the actual installed runtime, not just its version.

Build JavaScript off-device. The current `bridge/package-lock.json` has no
Android ARM64 binary for the TypeScript compiler or `@lydell/node-pty`.
The compiler is only needed at build time. `terminal/pty.ts` selects the
packaged Android helper rather than loading a desktop Node addon. Companion
commands in `companion/tools.ts` still run as separate child processes.

## 0. Runtime acceptance criteria

Run inside a real Termux session, not an ADB shell. Use a disposable private
`CODEAW_HOME`, a separate test repository, a free loopback port and no existing
credentials, agents or pairings. Leave the installed desktop Bridge alone.

- Record Android, ABI, Termux and Node versions, not environment dumps. Probe
  `node:sqlite` with a file-backed transaction, exclusive writer and reopen.
  Reuse the recovery checks in `bridge/scripts/runtime-smoke.ts`.
- Exercise a private Unix control socket, loopback HTTP and TLS, a child shell,
  Git and cancellation. Check for denied network-interface enumeration. Run
  the host-built JS with only production dependencies and no native addons.
- Confirm `start`, `status`, `stop` and a second start. Check `/api/health`
  **and** `initialize._meta.codeaw.runActivity`: `runtime/runs.ts` can disable
  recording after a storage error while the server still answers HTTP.

**Decision:** report the exact failing probe or a passing device matrix before
building an installer. If SQLite fails, test a supported Termux Node build;
do not ship an in-memory substitute or silently lose run history.

## 1. Same-phone MVP

1. **Platform and storage.** Centralize Termux detection using Android runtime
   and Termux environment evidence, not CPU or `uname` alone. Resolve tools
   from the Termux path and prefix instead of assuming `/bin/bash`. Keep
   `$HOME/.codeaw`, temp sockets and the selected project in private storage,
   not shared storage. Preserve `PathGuard`, private file modes, approval and
   cancellation rules. A shell still runs with the Termux user's privileges.
2. **Connection.** Default Termux to `127.0.0.1:7860` only. Handle unavailable
   discovery in `bridge.ts`, `util/tailscale.ts` and `desktop/pairing.ts`,
   including startup output, rebind and `pair`. Never fall back to a wildcard.
   Use the app's existing manual URL and one-time code flow; no second screen
   needed. Test `ws://127.0.0.1:7860/acp` as the initial address, then verify
   authenticated TLS discovery and Bridge identity on reconnect. Do not grant
   access based on loopback alone or relax Android-wide transport policy.
3. **Useful work.** Enable Companion through normal provider settings. Start
   with a local test provider and a minimal ACP fixture. Then separately verify
   one live provider reachable without the laptop, with user authorization.
   Test streaming, file edits, Git diff, denying and approving commands, and
   stopping a running child. Do not assume an external agent works just
   because its launcher is an npm package.
4. **Unsupported features.** Report terminal availability in the existing
   `initialize` metadata; old servers without the field keep current behavior.
   Guard server-side open requests and peer terminal grants, and omit unavailable
   capabilities from `subbridge/network.ts`. Keep desktop services, tray,
   remote desktop and incompatible binary installers/updates out of this path.

**Pass when:** the Android app pairs without a QR scan, completes a Companion
turn in a test project and reconnects after a full Bridge process restart with
the same identity, chat and recorded run. Also test expired/replayed codes,
revocation, a blocked workspace escape, an interrupted turn without duplicate
execution, and a screen-off/resume cycle. Report fixture and live results
separately. Host tests do not replace these phone checks.

## 2. Packaging and recovery

- The builder copies current JavaScript outputs and the license, installs
  locked production dependencies in a fresh folder without optional binaries,
  lifecycle scripts or bin links, and rejects native build-host artifacts.
  It unpacks outside the checkout and checks SQLite, CLI initialization, the
  embedded SSH provisioning script and the `ssh2` JavaScript fallback.
- The installer verifies the archive against the exact `SHA256SUMS` entry
  before extracting regular files. This detects corruption, not a compromise
  of the release source. Both version IDs live in one atomically replaced
  launcher. Reinstalling identical content keeps the rollback target. Cached
  versions are rehashed before reuse. A hard kill can leave an inert staging
  directory or temporary launcher; retry the installer, not a partial file.
- The release workflow verifies the artifact's checksums, then generates the
  full release `SHA256SUMS`. The desktop `bridge-update.json` must not include
  Termux: existing desktop updaters reject unknown target keys.
- **Phone verification, 2026-12-29:** staged two different locally numbered
  Linux builds under an isolated Termux home. Fresh install, repeat install,
  checksum rejection, killing the installer immediately before the command
  switch, retry, offline rollback and reactivation all passed. The test project
  and Bridge state remained in place. The packaged smoke also passed. This
  does not establish that any GitHub release has been published.

## 3. Local interactive PTY

`native/termux/pty.c` is the only native executable allowed in the package.
The builder checks for a 64-bit ARM Android PIE and sets its execute bit even
when cross-compiling on Windows. The Android installer verifies the controlling
TTY probe before switching versions. The Bridge checks the adjacent helper
and Bash before enabling the terminal UI. It never searches a project or
`PATH` for this helper. Missing support disables PTYs, not Companion.

`forkpty` creates a new session per tab. Input and output remain separate
from a private resize/control pipe; closing the pipe also handles unexpected
Bridge death. Cleanup targets the tab's own terminal session, not other tabs
or processes that deliberately started a different session. Workspace checks
and replay use the existing terminal manager. No tmux or peer grants are enabled.

**Android 13 ARM64 verification:** tested the packaged helper with real
pairing and TLS, UTF-8, resize, Ctrl-C, detach/reconnect, cross-device denial,
revocation, final output and exit status, foreground/background job cleanup
and abrupt Bridge death. An isolated Android test APK using Codeaw's Flutter
`BridgeClient` and `ShellController` also exercised the interactive path.

### Separately gated extensions

| Extension | Required evidence before enabling |
| --- | --- |
| Persistent or delegated terminals | Verify managed tmux persistence and peer grant isolation separately before enabling either. |
| External agents | Test each actual adapter on Android: install, authenticate, prompt, approve a tool, cancel and resume. List results per adapter; never substitute a Linux binary. |
| Remote access | Explicit opt-in only. Verify routing from another device, authenticated TLS, revocation and VPN loss/recovery without widening the listener. |
| Background operation | Measure screen-off survival and recovery after Android terminates the process. Document manual recovery before considering opt-in startup. Do not promise always-on service or require disabling device protections. |
