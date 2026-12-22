# Subbridge

“Main” is the Bridge you use for administration, not a special server build.
SSH installs another copy of the full Bridge and establishes a **pairwise**
trust relationship. Each Bridge owns its own files, agents, permissions, jobs,
terminals and runtime ledger. A phone switches its ACP connection to the
destination. Neither Main nor the SSH connection is in the data path.

```text
                     pinned SSH (maintenance only)
                ┌───────────────────────────────────┐
                │                                   ▼
             Bridge A ◄──── authenticated RPC ───► Bridge B
                ▲                                   ▲
                └────── direct ACP/HTTP ────────────┘
                               phone
```

## Set up

1. Use builds with Subbridge support on both ends and an updated app. An
   existing standalone setup needs no config migration. Provisioning uses the
   existing `install.sh` **nightly** channel; a published artifact must include
   `service ensure` and `subbridge enroll` before this can work against that
   channel. A locally built release is used in the offline test below.
2. Use a normal Linux account on x64 or ARM64, with a systemd user manager.
   The installer detects glibc/musl and verifies the release checksums. The
   probe checks `curl`, `tar`, `sha256sum`, standard shell utilities, `flock`,
   `systemctl` and `journalctl`. For operation after logout, check user
   lingering with the system administrator. Codeaw does not enable it, run
   sudo, install Tailscale, or install any agent credentials on your behalf.
3. Make both Bridges reachable by each other **and by the phone**. The
   default uses the existing Tailscale interface and `listen.port` (7860 by
   default). Keep the normal `listen.hosts: auto`. Alternatively set the
   top-level `subbridgeUrl` in the local `config.yaml` to the reachable
   HTTPS origin of a trusted TLS proxy forwarding HTTP and WebSocket upgrades
   to the loopback listener. The SSH form can override the remote origin.
   No credentials, query string or path prefix in these URLs. Loopback URLs
   are for same-host testing, not phones. Use actual tailnet connectivity and
   ACLs: a CGNAT address or `.ts.net` suffix alone is not proof of encryption.
   With a native `ws://` route, allow the additional authenticated TLS
   connection described below. For a single externally reachable port, use
   an HTTPS origin instead.
   Never publish the plaintext listener to the Internet. Management credentials
   also pass through any terminating TLS proxy; do not log headers or bodies.
4. On a **directly paired** device open Settings → Subbridge → SSH. Enter the
   Linux username, host and port. The first handshake stops before authentication.
   Compare the displayed SHA-256 host-key fingerprint with the one from an
   independent trusted console (for example `ssh-keygen -lf
   /etc/ssh/ssh_host_ed25519_key.pub -E sha256` for an Ed25519 host key).
   Do not confirm a discrepancy. Use a password or an OpenSSH/PEM private key
   with optional passphrase. Prefer a dedicated key. SSH credentials reach
   Main in the authenticated request; they are neither saved for subsequent
   calls nor placed in shell arguments. The SSH profile stores only the
   destination, user, port and host-key fingerprint.
5. Probe, then install/link. Choose the **reciprocal** scopes below explicitly.
   A re-run uses the same managed installation, checks its identity, preserves
   its matching user unit and ensures it is started. Re-run install to change
   scopes; use upgrade to replace an older managed binary. Install does not
   adopt a different executable or an unmarked installation. `flock` prevents
   overlapping mutations. A service or network failure can leave one side
   enrolled: check both sides, fix the failure and repeat with the same pin.
   After install, upgrade, or a linked service start/restart, the controller
   probes the target with an authenticated peer request. `reachable: false`
   means the service command succeeded but readiness could not be verified.
   The profile remains available for diagnosis. Do not treat the SSH exit
   code as evidence that the service is reachable from the phone.
6. Configure workspaces and ACP agents on the target as on any standalone
   Bridge. With device sharing enabled, refresh while connected to the
   issuing Bridge. Wait for the new computer to appear in the native host
   switcher before taking Main offline. Browser clients remain same-origin:
   open the other Bridge's own web UI rather than transferring a bearer
   across browser origins. To see active work on multiple hosts, open the
   switcher and select [All Bridges](subbridge-inbox.md). The app queries
   each saved host directly, and opens the selected item on its owner.

### Direct device transport

**Upgrade the Bridge before upgrading a native client using a plaintext
network URL.** Existing device credentials and Tailscale addresses can be
reused. A network `ws://` URL is a discovery address only. The new client
never falls back to sending the bearer to an older plaintext server. For
new network pairings use the updated QR code, or enter a short code on a
trusted HTTPS origin. Manual short codes still work on local loopback.
Legacy unqualified standalone HTTPS and local profiles continue to work.

1. The QR contains a separate 256-bit one-use bootstrap secret, not a key
   derived from the short pairing code. Its verifier expires with the pairing
   code. Treat the QR and pairing link as private. Already-paired devices
   use their own token verifier instead.
2. The native client makes a challenge request to `POST /api/device/tls`.
   It sends a fresh nonce, device ID (or `pair`) and a domain-separated
   HMAC-SHA256 proof, **not** a bearer, short code, private key, or SSH
   password. It checks the response MAC, nonce binding and previously known
   Bridge ID. The response cannot redirect to another host. A failed proof,
   identity mismatch, network interruption or redirect aborts that route.
3. For a plaintext discovery route, the proof authenticates an ephemeral
   HTTPS port and certificate SHA-256 fingerprint. The listener binds to the
   same local interface, on an OS-assigned TCP port, and is shared across
   verified connections during this Bridge process. The native client uses
   a dedicated empty trust store and exact DER fingerprint matching before
   transmitting credentials over HTTPS or WSS. It does not change global
   certificate trust. Even relaying a real discovery reply does not give a
   different endpoint the TLS private key. A failed VPN may prevent access;
   it cannot silently downgrade this connection to plaintext.
4. For an existing HTTPS/WSS origin the app keeps normal PKI validation and
   verifies a separate origin-bound challenge for identified profiles. The
   browser stays on its own trusted origin. Like the serving Bridge, a
   terminating reverse proxy must be trusted with the bearer and SSH request.
   Configure the proxy to forward `/api/device/tls` and the `X-Codeaw-*`
   headers. Never log these values.
5. Device verifiers also protect the bootstrap response. Protect `devices.json`
   and `pairing.json` as credentials, not just metadata. They are excluded
   from workspace APIs and stored with private POSIX permissions. An attacker
   who controls the Bridge account or its verifier store is **inside** this
   trust boundary. Revoke and re-pair after compromise.

The classic standalone API remains available for existing clients. It does
not make unmodified legacy clients safe on an untrusted plaintext network.
Keep listener ACLs in place, and do not publish raw HTTP.

Use the management page for health, installed agent names, active turn count,
CPU/RAM and version. Health is sampled, not a guarantee that the phone has the
same route. SSH actions include start, stop, restart, upgrade, last 100 service
journal lines, and removal. Log redaction is best effort: keep diagnostics
private. Stop/restart/upgrade/removal affect that machine's jobs and shells.
Removal checks the Bridge ID, forgets this link, uninstalls the service and
removes the managed application and symlink, **not** the user's configuration
or history. It is not a secure wipe; other trust records remain in the home.

## Who is trusted?

| Grant | Authority |
| --- | --- |
| Link only | Exchange authenticated status, capabilities and agent names. No device or MCP delegation authority. |
| `devices` | Each peer may authorize **its own locally paired devices** on the other. This is full normal device access, including the account's shell, not a read-only view. Imported credentials cannot use the provisioning, grant, revoke or unlink APIs. |
| `delegate` | Allow the existing MCP conversation tools to operate on peer-owned child conversations. Requires `mcp.enabled` and `mcp.conversations: true` on both nodes. See [authorization and examples](subbridge-mcp.md). |
| `agentTerminal` | **Separate one-way opt-in on the destination**, not inherited from `delegate` or `devices`. A directly paired administrator can allow a linked peer's interactive agent chats to use dedicated shells here. This grants the executing OS account's privileges. See [direct agent terminals](subbridge-agent-terminal.md). |

On a directly paired device, open **Subbridge → 跨電腦委派授權** to grant
one mutation, an active source run or a persistent policy. Select the exact
destination, agent, models, reasoning levels, directories, operations, modes
and budgets. These grants do not change agent sandboxing. A definitive
pre-admission rejection refunds the reservation exactly once; a lost reply
does not. See [policy rules, audit and reconciliation](subbridge-mcp.md).

Only link machines you administer and trust. Terminal/agent execution with an
OS account's rights is not isolated from that account's own files. API scope
checks are not a sandbox against an OS-level compromise. Use a separate user
and suitable agent sandbox where needed. No transitive grants: linking A to B
and A to C does not give B authority on C. Link B and C explicitly if needed.
Each Bridge's Companion, notifications, background tasks, Den/Tako shares and
provider configuration remain local. No process, SSH secret, device database,
SQLite file or provider configuration is replicated.

### Identity, discovery and protocol

- A random persistent `b_` + 32-hex `bridgeId` lives under
  `<config home>/subbridges/`. Do not clone this directory between nodes.
  The private peer key is generated on first enrollment, protected by private
  directory/file permissions on POSIX and current-user DPAPI on Windows.
  `PathGuard` excludes the directory. SSH exchanges public descriptors via
  local CLI stdin/stdout, not an open network registration endpoint. A changed
  key requires investigation and explicit unlinking. Back up the home securely.
- `POST /api/subbridges/rpc` accepts only authenticated NaCl boxes from
  pinned peers. Only the sender ID, nonce and ciphertext are outside. The
  encrypted envelope binds both IDs, the SSH enrollment generation,
  request/response direction, request UUID, timestamp and protocol. Responses
  must match the outstanding request. Re-enroll old links on both updated
  Bridges to establish a generation. Replacing scopes or re-linking after
  withdrawal creates a fresh generation.
  Request IDs are claimed on disk before dispatch, with a bounded replay
  window. Keep clocks synchronized within 60 seconds. Static peer keys do
  not provide forward secrecy; use Tailscale or HTTPS as well.
- Health checks run on startup and every 15 seconds. Both sides advertise
  supported versions and capabilities; v1 requires an intersection containing
  1. Calls fail closed for unknown credentials, scopes or versions. No
  redirects, arbitrary RPC methods or public SSH execution API. Management
  uses header bearer authentication only: `GET /api/subbridges` and
  `POST /api/subbridges/{ssh,grant,revoke,forget}`. `/api/pair` and ACP
  initialize metadata advertise the Bridge ID. Legacy manual pairings
  continue to work without peer discovery.
- For each authorized destination the native app computes the hex HMAC-SHA256
  of UTF-8 `codeaw-subbridge-v1:<destination bridgeId>` keyed by the UTF-8
  local pairing token. The issuing Bridge checks the SHA-256 verifier against
  the calling device and forwards **only the scoped verifier**, local device
  ID and name through the encrypted link. The destination uses a stable,
  issuer- and destination-qualified device ID. The original bearer never goes
  to the peer. The app keeps the distinct bearers in its existing secure
  host store. Possession of the original pairing credential is powerful:
  revoke it at the issuer if compromised.

### Partitions and recovery

- Disconnected peers retain prior grants and keep executing. They cannot
  authorize new devices or accept new cross-node work through an offline
  issuer. The native app keeps previously authorized endpoints even when
  offline; switching does not require a successful check with Main.
- Revoke a device on its issuer using the management page or `codeaw-bridge
  revoke <device-id>`. Each health exchange reconciles only that issuer's
  authorized device IDs and issuer-scoped revocation records. A delayed
  pre-revocation grant cannot undo a received veto. Revocations take effect remotely on the next
  successful exchange, **not during a partition**. For immediate local
  containment revoke the imported ID on the destination; this persists a veto
  against reissuance to that pairing. Pair again for a new identity. Existing
  ACP sockets are checked every two seconds. Revocation removes access; it
  does not undo work or terminate a process that has already been admitted.
- Forgetting a computer in the phone's switcher hides it on that phone; it
  does not revoke a stolen credential. Unlinking in management withdraws
  local trust and attempts reciprocal unlink, retrying on health checks.
  A retired public descriptor may authenticate a repeated unlink only, so
  a lost acknowledgment can be recovered without restoring access. A delayed
  unlink or acknowledgment cannot withdraw a newer generation.
  If unconfirmed, verify and unlink on the other node too. Do not rely on
  eventual synchronization when the issuer is compromised.
- Terminals use the normal `_codeaw/terminal/*` methods on the destination,
  including per-device tabs, resize, input, replay by sequence and detach.
  Ordinary PTYs survive losing the phone or Main, not restarting the
  executing service. Opt in to [managed tmux](subbridge-terminals.md)
  on Linux to keep shells across restarts of that service too.

## Verification without deployment

From `bridge/` after installing dependencies:

```sh
npm run typecheck
npm run build
npm test -- test/device-tls.test.ts test/subbridge.test.ts test/subbridge-mcp.test.ts test/subbridge-ssh.test.ts test/subbridge-inbox.test.ts test/tmux.test.ts
```

The SSH tests use an ephemeral loopback SSH server. On Linux the installer
fixture uses an isolated temporary HOME, local archive, and simulated service
manager. To exercise the actual Linux CLI, build it and opt in:

```sh
node scripts/build-binaries.mjs --target bun-linux-x64 --out-dir dist/subbridge-test
CODEAW_TEST_SSH_CLI=1 npm test -- test/subbridge-ssh.test.ts
```

On Windows set `CODEAW_TEST_WSL=1` as well to opt into the Linux fixture in
WSL. For a release-runtime PTY test compile `scripts/subbridge-smoke.ts` with
Bun for Linux, excluding `@lydell/node-pty`, `cpu-features` and `*/sshcrypto.node`
as in the binary build, and run it on Linux. The smoke starts two isolated
Bridge listeners. From `app/`, run `flutter test test/subbridge_e2e_test.dart`
for the actual Flutter client, using test secure storage, and
`flutter test test/secure_transport_test.dart test/subbridges_test.dart test/all_bridges_test.dart`
for negative transport checks, grants, policy controls and host-store behavior.
Run `node --import tsx scripts/device-tls-smoke.ts` in `bridge/` to verify
the TLS pin on a real socket. See also [isolated systemd service check](subbridge-systemd-test.md)
and [Linux tmux persistence](subbridge-terminals.md).

Before rollout, repeat on a disposable Linux host with real systemd, logout
and reconnect, check the published artifact and tailnet routing, and test a
physical phone on a separate network. Confirm a changed SSH key blocks
authentication, an unrelated device cannot attach to the terminal, and
revoking at the issuer while disconnected is enforced after reconnection.
