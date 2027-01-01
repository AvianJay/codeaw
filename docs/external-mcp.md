# Connect an external app to Codeaw over MCP

Run the Codeaw bridge on the computer that hosts your agents. External clients can connect via Streamable HTTP or launch `codeaw-bridge mcp` as a stdio relay. Both use the same authenticated MCP tools and resources. The per-chat MCP tools that Codeaw injects into its own ACP agents are separate and unchanged.

## Pair the client

1. On the bridge computer, run `codeaw-bridge pair` (with the same config file as the running bridge). The one-time code expires in five minutes.
2. Send the code to the running bridge's pairing endpoint. For example, on the bridge computer:

   ```sh
   curl --fail-with-body -sS http://127.0.0.1:7860/api/pair \
     -H 'Content-Type: application/json' \
     --data '{"code":"YOUR-PAIRING-CODE","deviceName":"My MCP client"}'
   ```

3. Store the response's `token` in your client's secret store or protected local configuration. Use a different pairing for each independently trusted client. The pairing code is not the token.

This token grants paired-device access, **not** read-only access. The client can read conversation and workspace data, start agent turns, resolve approvals, control its shells, and send notifications or messages using configured services. Only pair clients you trust with that access. Do not commit the token, embed it in a URL, or send it over untrusted plaintext HTTP. Use loopback on this computer or HTTPS over your private network for remote access. To invalidate a token, run `codeaw-bridge revoke <id-or-name>`.

## Streamable HTTP clients

Set the MCP endpoint to `http://127.0.0.1:7860/mcp` (or your private bridge URL, including `/mcp`). Configure an `Authorization: Bearer <paired-device-token>` header using your client's secret handling. For example, Codex accepts:

```toml
[mcp_servers.codeaw]
url = "http://127.0.0.1:7860/mcp"
bearer_token_env_var = "CODEAW_MCP_TOKEN"
```

Set `CODEAW_MCP_TOKEN` in the environment of the Codex process. For Cursor, select an HTTP MCP server in the MCP configuration and use the same endpoint and bearer header. There is no OAuth flow or cross-origin browser access. This endpoint responds with JSON, not a persistent SSE stream; it does not issue an MCP session ID.

## Stdio clients (such as Claude Desktop)

Add this server to your client's MCP settings. Use the absolute path to the installed `codeaw-bridge` binary if the client does not inherit your shell's PATH.

```json
{
  "mcpServers": {
    "codeaw": {
      "command": "/path/to/codeaw-bridge",
      "args": ["mcp"],
      "env": {
        "CODEAW_MCP_URL": "http://127.0.0.1:7860/mcp",
        "CODEAW_MCP_TOKEN": "<paired-device-token>"
      }
    }
  }
}
```

`CODEAW_MCP_URL` defaults to `http://127.0.0.1:7860/mcp`. The optional `--url` and `--token` arguments override their corresponding environment values; prefer the environment or a client secret store so the token does not appear in process arguments. The relay writes only protocol messages to stdout.

## Using the tools

- Start with `bridge_info` to inspect agents, workspaces, and which optional services are enabled. Browse `codeaw://bridge/info`, `codeaw://sessions`, `codeaw://inbox`, and `codeaw://cpa/quota`.
- Use `create_session` to open an empty chat or `list_sessions` to find an existing one. `send_message` and `companion_chat` submit one turn and return the prompt ID. Set `waitMs` (up to 25 seconds) to wait for completion after acceptance; otherwise, follow the session with `read_session` and its `nextCursor`. A read does not send another prompt. If you retry a send after a network failure, pass the same caller-generated `promptId` to avoid duplicate turns.
- `send_message` defaults to `delivery: "queue"` and waits behind earlier messages, even if the chat is idle waiting for a worker. `delivery: "auto"` can go first or insert into a running turn if the agent supports it. `cancel_queued_message` withdraws one that has not started.
- Call `read_session` with `format: "messages"` to get whole messages, latest first, then only new ones with `nextCursor`. `finalOnly: true, limit: 1` returns just the result. Without `format` it returns stream fragments as before.
- `answer_question` answers an agent's open background question from `list_inbox`, only with the user's own decision.
- Use `list_inbox` or `read_session` to see pending approvals. Only choose a published permission option after obtaining the user's approval; pass the request ID, session ID, run ID if present, and revision along with the option ID.
- File and Git tools use the bridge's workspace guard. Terminals belong to the paired device that opened them and stay available until closed or until the bridge stops.
- Companion tasks, memory, schedules, and messaging channels use the configured Codeaw companion and its existing review and destination restrictions. CPA uses the bridge's saved configuration; call `get_cpa_quota` without arguments for account IDs, then supply an `accountId` for one account's quota. Notifications use the bridge's configured push notifier and its message detail settings.

## Memory

`memory_search`, `memory_read`, `memory_handoff`, `memory_sources` and `memory_write` cover the memories and past conversations of every agent on the bridge and on linked bridges ([memory.md](memory.md), in Chinese). The paired client acts as you, so the sharing policy between agents does not limit it.
