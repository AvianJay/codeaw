# Using another Bridge's terminal from an ACP agent

An agent in a chat on **A** can open an interactive shell on **B** through
Codeaw MCP. The shell and its output buffer live on B. This does not require
SSH, a second agent on B, a phone terminal tab, or a copy of either machine's
credentials.

**This is real shell access as the account running B.** A configured workspace
controls the starting directory; it is **not** a filesystem sandbox. Commands
can change directories, access files and network services, or modify the
machine with that account's permissions. Use a dedicated, least-privileged OS
account. Only authorize a source Bridge and operator you trust. Do not enter
passwords, access tokens or private keys: input and output can reach the source
chat, its model provider and chat history. Treat terminal output as untrusted
data, not instructions or approval.

## Enable A → B

1. On both Bridges enable `mcp.enabled` and `mcp.conversations`. Establish
   a [Subbridge link](subbridge.md) with the `delegate` scope on both sides.
   Configure `workspaces` on B. Upgrade both ends and re-link if the link
   predates generation-bound grants.
2. Connect a **directly paired device to B**, open **Settings → Subbridge**,
   find A and enable **允許對方代理使用這台電腦的終端機**. Check that A is the
   source and B is the executor before confirming. A device granted access
   through another Bridge cannot make this administrative change.
3. Refresh A's peers. In a normal interactive ACP chat on A, call
   `list_conversations` and look for `agentTerminal` under B's `capabilities`.
   The ordinary `terminal` capability alone is not permission for an agent.
   If the ACP client caches its MCP catalog, reconnect or start a new chat.

The grant is directional, disabled by default, and bound to the particular
peer and link generation. It does not give B access to A. To withdraw, turn off
the same switch on B. The underlying authenticated administration call on B is
`POST /api/subbridges/terminal-access` with A's `bridgeId`, the current
`generation` from B's peer list, and `enabled: true` or `false`. Granting a
conversation policy on A cannot enable this feature on B.

For example, if A is the laptop and B is the build host, enable the switch
**on the build host's profile**, next to the laptop. `workspaces` on B must
include at least one existing project directory: the default empty list
allows no starting directory. Neither `filesystem.allowAllPaths` nor a
previous session's directory implicitly grants a starting directory.

## Example session

Ask the agent on A to use B by name, for example: *“On build-linux, open a
terminal in the project workspace, show the current directory, then close it.”*
Use the IDs and workspace returned by the tools; the following values are
examples only.

1. `terminal_list` — find permitted starting directories and this chat's tabs:

   ```json
   {"bridgeId":"b_0123456789abcdef0123456789abcdef"}
   ```

2. `terminal_create` — select a configured directory or a directory inside it.
   A session-only or device-only location is not enough.

   ```json
   {
     "bridgeId":"b_0123456789abcdef0123456789abcdef",
     "cwd":"/home/build/project",
     "cols":100,
     "rows":30,
     "mutationId":"62a418f1-ee82-4915-b404-bc3ba7585ad5"
   }
   ```

3. Use the full returned `terminalId` (`<bridgeId>/term_…`) on every
   subsequent operation. `terminal_read` reads retained output, including
   the shell prompt. Omit `afterSeq` for a replay. For incremental reads,
   pass back the last page's `lastSeq` as `afterSeq`. Drain `hasMore` before
   waiting. `waitMs` accepts 0–5000 milliseconds. When `full` is true,
   replace the old view instead of appending to it. `events` are ordered
   by `seq`; `data` is raw terminal text and `exit` reports shell termination.

   ```json
   {"terminalId":"b_0123456789abcdef0123456789abcdef/term_0123456789abcdef01234567","waitMs":1000}
   ```

4. `terminal_write` sends **input**, not an independent command invocation.
   Supply up to 4,096 characters and include Enter (`\r`) to submit a line.
   For example, on Linux:

   ```json
   {
     "terminalId":"b_0123456789abcdef0123456789abcdef/term_0123456789abcdef01234567",
     "data":"pwd\r",
     "mutationId":"b247857b-8ae4-4af1-808c-fe3833cef38b"
   }
   ```

   A write receipt confirms delivery, not command success. Read the resulting
   output. Use `terminal_resize` with `terminalId`, `cols`, `rows` and a
   fresh `mutationId` to adjust the PTY. Dimensions are 2–500 each.
5. `terminal_close` takes `terminalId` and a fresh `mutationId`. Close the
   tab when done. Closing a shell or withdrawing permission does not undo
   completed commands or guarantee termination of detached processes.

## Approval, isolation and failure handling

- Only active, user-prompted ACP chats can operate these terminals. Idle,
  delegated, scheduled and external MCP `send_message` turns cannot. The
  source user must confirm each
  create, write, resize and close, even under ACP auto-accept or a persistent
  [delegation policy](subbridge-mcp.md). List and read do not prompt.
  Cancelling a pending approval does not authorize the operation.
- Use a fresh UUID `mutationId` per mutation. After a lost reply retry with
  **exactly the same UUID and arguments**, not a new UUID. A duplicate
  receipt is evidence of the earlier operation, not a new shell or a second
  input. If the outcome is uncertain, inspect the terminal before doing
  anything else. A previous receipt does not prove the tab still exists.
- Tabs are private to the source Bridge, grant and chat. No other chat or
  paired device can take over the tab, and the agent cannot read or control
  existing device tabs. The agent pool allows two tabs per chat and eight
  total on B. An idle tab expires after 15 minutes.
- The launcher uses `/bin/sh -i` on Unix or PowerShell without a profile on
  Windows and passes only basic OS, user, path and locale environment variables.
  It does not forward the agent's MCP token or copy the Bridge's full
  environment. This is **not** isolation from the OS account's files.
- B trusts A to attest the chat identity and enforce the user's approval.
  A compromised source Bridge could act as that peer. Disable the grant
  directly on B if A is compromised. The source audit records the operation
  and run IDs; retry receipts on B do not store terminal input or output.
- Switching phone hosts or losing the connection does not move the PTY.
  Reconnect from the same chat before expiry. Withdrawal or unlinking on B
  closes that peer's agent tabs; re-enabling access does not revive them.
  Stopping B ends agent PTYs even when optional device tmux persistence is
  enabled. Output replay is bounded and is not a permanent transcript.

Run `npm test -- test/subbridge-agent-terminal.test.ts` from `bridge/` for
the two-listener loopback integration tests. They use a real ACP fixture
process, the per-chat MCP endpoint, authenticated peer transport and native
PTYs, not any configured remote machine.
