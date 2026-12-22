# SSH disconnect: isolated systemd check

This opt-in test needs Linux (or WSL) with an **already running** systemd
user manager, `systemd-run`, `curl`, and a matching standalone Linux build.
It does not install or enable a service, change lingering, provision an
account, or download a release.

From `bridge/`, for x64:

```sh
npm run build
node scripts/build-binaries.mjs --target bun-linux-x64 --out-dir dist/subbridge-test
CODEAW_TEST_SSH_SYSTEMD=1 npm test -- test/subbridge-ssh.test.ts -t 'isolated systemd user Bridge'
```

Use `bun-linux-arm64` on ARM64. For Windows PowerShell with Linux in WSL,
after the same build:

```powershell
$env:CODEAW_TEST_WSL = '1'
$env:CODEAW_TEST_SSH_SYSTEMD = '1'
npm test -- test/subbridge-ssh.test.ts -t 'isolated systemd user Bridge'
```

The test uses ephemeral SSH credentials and a pinned loopback SSH2 server.
It runs the Bridge's SSH `start` operation against the packaged Linux CLI.
A test-only `systemctl` adapter redirects that CLI's start request to
`systemd-run --user --collect`, using a random transient unit with a 90-second
runtime limit, a temporary HOME, no agents, an isolated config and a random
loopback-only port. The test closes the SSH connection and listener, then
twice checks that systemd still reports the original main PID, the Bridge
control socket agrees, and `/api/health` responds. Cleanup stops the transient
unit, checks that it is inactive and removes the temporary directory.

**What this proves:** the service process outlives the SSH transport without
a tunnel or a resident management process. **What it cannot prove:** logout
behavior of a real `sshd`/PAM session, systemd user-manager survival after the
last login, or connectivity from a different machine. Verify those separately
on a disposable Linux account under the intended host's login and lingering
policies. Do not log out an active user's account for this test.
