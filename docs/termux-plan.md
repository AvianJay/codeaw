# Native Termux Bridge

**Experimental, phases 0–1.** The phone hosts the project and Bridge; a model
provider is still required. No root, PRoot, VPN or laptop is needed at runtime.
This is not a Linux ARM64 build. There is no release installer yet.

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

Only foreground use and loopback are supported. The CLI rejects network binds,
shared storage for configuration and workspaces, and desktop-only commands.
Interactive terminals, managed tmux, desktop capture and agent auto-install
are unavailable. Older Android clients may still show unavailable buttons.

## Developer build and verification

Use a **clean** checkout on the build machine. In `bridge/` run `npm ci` and
`npm run build`. Stage `dist/`, `package.json`, `package-lock.json`,
`scripts/termux-smoke.mjs` and `test/fixtures/acp-lifecycle.mjs` preserving
their relative paths in a new directory. In that directory run
`npm ci --omit=dev --omit=optional --ignore-scripts`. Do not copy an existing
desktop `node_modules` tree. Transfer this directory, including its production
dependencies, to a private folder under Termux `$HOME`.

Use native Termux `nodejs-lts` and `git` with matching runtime libraries. Test
with `node scripts/termux-smoke.mjs` from the staged directory. It uses a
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
The compiler is only needed at build time. `terminal/pty.ts` loads the PTY
adapter when opening a terminal, whereas `companion/tools.ts` runs individual
shell commands through child processes. **Chat and approved commands can be
tested before interactive terminal support.**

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

## 2. Package the verified MVP (future)

- Stage `dist/`, package metadata, licenses and locked production dependencies
  in a clean CI directory. Omit optional platform binaries and install scripts;
  verify imports, required assets and the `ssh2` JavaScript fallback from the
  unpacked archive, outside the checkout. Reject native build-host artifacts.
- Publish a separate `codeaw-bridge-termux-arm64.tar.gz` with `SHA256SUMS`
  only after release approval. A dedicated installer should check prerequisites,
  verify the archive, stage a versioned install under private `$HOME` and switch
  the launcher only after checks pass. Keep state outside the install tree.
  Start in a foreground session. Upgrade by reinstalling and restarting the
  process, not by requesting a config reload.
- Test clean install, repeat install, failed checksum, interrupted upgrade and
  rollback with retained data. Keep the Termux asset outside the desktop update
  manifest: existing `updater.ts` rejects unknown target keys. Run existing
  installer, network, device TLS, Companion and Flutter host/transport tests.

## 3. Independently gated extensions (future)

| Extension | Required evidence before enabling |
| --- | --- |
| Interactive terminal | Prototype a Bionic PTY helper behind `ShellProcess`. Verify UTF-8, resize, Ctrl-C, detach/replay, exit, child cleanup and device ownership. Pipes are not a PTY. Test managed tmux and peer agent terminals separately. |
| External agents | Test each actual adapter on Android: install, authenticate, prompt, approve a tool, cancel and resume. List results per adapter; never substitute a Linux binary. |
| Remote access | Explicit opt-in only. Verify routing from another device, authenticated TLS, revocation and VPN loss/recovery without widening the listener. |
| Background operation | Measure screen-off survival and recovery after Android terminates the process. Document manual recovery before considering opt-in startup. Do not promise always-on service or require disabling device protections. |
