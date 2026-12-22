# Managed Linux terminals

To keep terminal shells running when the **executing Bridge** restarts, install
`tmux` on that Linux host and add this to its `config.yaml`:

```yaml
terminal:
  tmux: true
```

Apply the change before starting work. Restarting the Bridge interrupts ordinary
PTYs and running ACP turns; existing processes are never migrated into tmux.
The option is off by default. Non-Linux hosts, missing tmux, or a failed
systemd scope launch use ordinary PTYs for new tabs. Clients can check the
actual `backend` (`tmux` or `pty`) in `_codeaw/terminal/open` and `list`.
`tmuxAvailable` means tmux was enabled and detected, not that a particular
shell has persistence. If a launch times out with an unknown outcome, retry
with the same `creationId` instead of creating another tab.

## Lifecycle

| Action | Effect |
| --- | --- |
| Hide/detach, disconnect, switch hosts, lose Main | No shell is killed. Reopen the same tab for output replay. |
| Restart the executing Bridge | The managed tmux server and shell remain running. The next list/open discovers surviving tabs for that device. Opening a tab reattaches the PTY and refreshes the screen. |
| Close/terminate | Destroy that tab's tmux session and remove its registration. |
| Restart the shell | Close, then open a new tab in the original directory. This is a **new** shell and terminal ID; existing work stops. |
| Reboot the machine or stop the tmux server | The shell cannot be restored. Stale registrations are discarded at discovery. |

Within one Bridge process the normal bounded event replay applies. After a
restart a full snapshot contains the current pane and up to 256 lines of
tmux scrollback, followed by a live redraw. This is not a complete transcript.
Use separate Codeaw tabs, not tmux session-renaming or server-management
commands. Each tab uses a private server rather than joining the user's default
tmux socket. tmux's usual prefix (`Ctrl+B`) is handled by tmux.

## Ownership and operational limits

The Bridge records tab ID, owning device, Bridge ID, creation/selection order,
original path, shell and optional retry ID under `managed-terminals/` in its
configuration directory (0700 directory, 0600 records). **No token, input or
terminal screen is stored in those files.** Only this Bridge's registered tabs
are restored, after checking the device and workspace. A revoked device cannot
reconnect. Revocation is not a process kill. Close tabs before decommissioning,
removing workspace access or disabling tmux; disabling hides registrations
without killing existing servers. Re-enable on the same Bridge to rediscover
surviving tabs. Avoid copying this directory to another host.

As with the normal PTY, the shell runs as the Bridge's OS account, not inside a
workspace sandbox. Distinct devices cannot address each other's terminals via
the Codeaw API; users with unrestricted shell access as the same Unix account
are **not** isolated from one another at the OS level.

For a systemd-launched Bridge, a new tmux server starts in a separate transient
`systemd-run --user --scope` so stopping the Bridge's control group does not
kill it. This does not edit the service unit or enable user lingering. Consider
the scope's own resource policy before opting in. The user manager, socket
directory and tmux server must survive for reattachment; e.g. a host that
terminates user processes at logout needs its administrator to permit lingering.
No recovery is promised across reboot, a private temporary directory that
disappears at service stop, or a removed systemd user manager.

## Verify

Run `npm test -- test/tmux.test.ts test/terminal-manager.test.ts test/terminal.test.ts`
from `bridge/`. The managed-session case requires Linux and real tmux. The
same loopback ACP fixture can be built as a standalone Bun executable using
`scripts/tmux-smoke.ts`. It checks two tabs, restart, off-Bridge output, scoped
ownership, resize, an idempotent retry and explicit termination.
