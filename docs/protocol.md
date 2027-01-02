# codeaw bridge protocol

The bridge is an **ACP v1 agent over WebSocket** (the WebSocket profile of the
ACP "Streamable HTTP & WebSocket Transport" RFD) that fronts local ACP stdio
agents and the native Antigravity CLI NDJSON adapter. Every client message is plain ACP v1
JSON-RPC; everything codeaw adds lives in ACP extension points:

- `_meta.codeaw` objects on standard requests, responses and notifications
- extension methods / notifications whose names start with `_codeaw/`

A generic ACP client can use the bridge as a normal agent. The codeaw app uses
the extensions for durability (replay after reconnect), multi-device sync and
the extra screens (files, git, pairing).

## Transport and auth

Remote desktop is a separate authenticated REST/WebSocket transport, available
even when the user's ACP bridge is offline at Windows sign-in. See
[remote desktop setup](remote-desktop.md).

| Endpoint | Desktop operation |
|---|---|
| `GET /api/desktop/info` | Version, local opt-in, availability, monitors, modes and privilege capabilities |
| `POST /api/desktop/sessions` | `{mode?, monitorId?, privilege?, fps?}` → `{sessionId, ticket, socketPath}` |
| `WS /api/desktop/sessions/:id/socket` | First text message `{type:"auth", ticket}`; ticket expires after 30 seconds and is single-use |
| `DELETE /api/desktop/sessions/:id` | End the authenticated device's own session |

REST uses Bearer device authentication; desktop WebSocket URLs contain no tokens.
An unverified socket closes after three seconds. Only one desktop control session
can exist; reservation expires if its ticket is not used. Device revocation also
ends active desktop sockets and their WebRTC peers.

Modes are `balanced`, `smooth`, `low`, `onDemand`; privileges are `user`, `system`.
`system` is available only after local installation of the advanced service.
FPS selection is 30 or 60 for `smooth`. Configure messages update mode, FPS or
monitor, while privilege changes require a new session.

JPEG frame messages are binary: a four-byte little-endian JSON-header length,
UTF-8 metadata, then tile bytes. Metadata contains `type:"frame"`, `epoch`, `seq`,
`width`, `height`, `sourceWidth`, `sourceHeight`, `full`, and
`tiles:[{x,y,width,height,offset,length}]`. Tile offsets are relative to the payload.
The client applies the whole frame before replying `{type:"ack",epoch,seq}`.
There is at most one unacknowledged frame. New screen generations start with a
full frame; old frames and input generations are discarded.

Text messages include `configure` with `options`, `refresh`, and
`input` with `epoch` and `input:{kind,...}`. Kinds are pointer, button, wheel, key,
text, release and sas. Pointer coordinates are normalized within the selected
physical monitor. Text is committed Unicode; special keys use Windows virtual-key
codes and explicit down/up. Release also works while input is paused.

The server sends `status`, `info`, `notice`, `error`, and `cursor`; cursor shape
changes include a bounded PNG and scaled hotspot. H.264 uses WebRTC media, with
`offer`/`answer` and `candidate` signaling on the desktop socket. Signaling and
video status carry `epoch`. Receiver stats adjust encoding bitrate; NACK and PLI
feedback support recovery. Failure falls back to JPEG balanced mode.

Desktop image data does not use ACP gzip framing or WebSocket deflate and is not
written to session history. Leaving the screen/backgrounding ends capture and
releases worker-owned input. The advanced gateway serves the same public origin
and verifies the private backend pipe's owner SID before forwarding credentials;
it imports no agent runtime.

| Endpoint | Purpose | Auth |
|---|---|---|
| `GET /acp` (WebSocket upgrade) | ACP JSON-RPC, one text frame per message | `Authorization: Bearer <deviceToken>` (browsers may use `?token=`) |
| `POST /api/pair` | exchange a one-time pairing code for a device token | pairing code in body |
| `GET /api/health` | liveness, version | none |
| `GET /api/device` | validate the saved device token; returns `deviceId` | Bearer |
| `GET /api/blobs/<sha256>` | image bytes referenced from the event log | Bearer |
| `GET /api/fs/raw?path=<abs path>` | raw file bytes (image preview) | Bearer |
| `GET /api/fs/raw?path=<abs path>&download=1` | original file bytes with an attachment filename, no preview/upload size cap | Bearer |
| `POST /api/fs/archive` | stream a ZIP of selected files/folders, `{path: <base directory>, paths: [<absolute paths>]}` | Bearer |
| `POST /api/uploads?sessionId=<id>&name=<filename>` | upload session attachment bytes, at most 512 MiB; HTTP 201 | Bearer |
| `POST /api/uploads?name=<filename>` | upload bridge-scoped attachment bytes, at most 512 MiB; HTTP 200 | Bearer |

The server pings every 20 s and drops sockets that miss two pongs. Clients
should also ping and reconnect with exponential backoff.

WebSocket compression is described under the local cache below. Web app assets
carry a weak `ETag` and answer `If-None-Match` with 304. Text, JSON and wasm
assets of at least 1 KiB are gzipped for clients that send
`Accept-Encoding: gzip`.

### Pairing

`codeaw-bridge pair` (or the first start without paired devices) prints a QR
code containing

```
codeaw://pair?u=<ws url>&u=<alt ws url>...&c=<code>&n=<host name>
```

The code is 8 characters (shown as `XXXX-XXXX`), single use, valid 5 minutes.

```
POST /api/pair  {"code":"K7QM2XWD","deviceName":"Pixel 9"}
200 {"deviceId":"d_...","token":"<64 hex>","bridge":{"name":"my-pc","version":"0.1.0"}}
```

Only the SHA-256 of the token is stored on the bridge. Devices are listed and
revoked with `codeaw-bridge devices`.

## Session ids

External session id = `<agentId>:<agent's own session id>`, e.g.
`claude:7fd23c2b-494b-44e5-a5d3-c7602ca708fd`. Treat it as opaque.

For `transport: agy`, the suffix is a stable bridge UUID. The adapter stores its
mapping to AGY's `conversation_id` under `data/agy/<agentId>/`; every subsequent
process uses `--conversation` with that native ID. Each session has its own
NDJSON subprocess, settings and working directory. Bridge history supplies replay.
`step_update` response deltas map to ACP message chunks; tool steps map to tool
calls/updates; `result.usage` maps to cumulative ACP usage in the prompt response.

AGY advertises text/embedded context and resume/close, with `steering: false`.
Inline images, interactive permissions and elicitation are unsupported by its
headless protocol. File resource links remain explicit text references; other
non-text content is rejected before invoking the CLI. Mid-turn prompts queue.
Model, mode and supported effort changes apply to the next turn by restarting
only that session with its native ID. Cancel terminates only its process tree.
Permission policy is inherited from local AGY settings; no approval bypass is added.

## initialize

The response is a normal `InitializeResponse` with

```jsonc
"_meta": { "codeaw": {
  "version": 1,
  "host": "my-pc",
  "projectless": true,                // supports managed no-project conversations
  "runEvents": 1,                     // local Run API v1; false if storage is unavailable
  "memory": true,                     // supports _codeaw/memory/*
  "editPrompts": true,                // supports _codeaw/session/fork (editing sent messages)
  "fileArchives": true,               // supports authenticated POST /api/fs/archive
  "autoAccept": {                     // bridge-side permission auto-accept defaults (absent on older bridges)
    "default": "off",                 // "off" | "edits" | "tools" | "all"
    "agents": { "claude": "tools" }   // per-agent overrides only
  },
  "agentTools": ["show_files", "suggest_replies", "notify", "get_cpa_quota", "memory_search", …],  // may include opt-in conversation tools; absent when off
  "bridgeUpdate": {                   // automatic bridge update status
    "state": "idle" | "checking" | "available" | "current" | "downloading" | "ready" | "installing" | "error",
    "installedVersion": "0.1.0+1",
    "updateAvailable": false,
    "progress": 0.5,
    "releaseVersion": "0.1.1+2",
    "message": "..."
  },
  "agents": [ AgentInfo, ... ]
}}
```

While an automatic update is running, the bridge sends the same object as the
`_codeaw/bridge/update` notification. The authenticated app can show progress
without blocking the current screen; the bridge keeps the update verification
and installer checks local to the desktop process.

Windows installer handoff runs independently of the old bridge process. Failed
or interrupted installation attempts suppress automatic retries of the same
channel/build/payload across restarts. A surviving bridge reports `error` on
installer failure or a bounded handoff timeout instead of remaining in
`installing` indefinitely; an explicit local install action can retry.

```jsonc
// AgentInfo
{
  "id": "claude", "name": "Claude Code",
  "status": "stopped" | "starting" | "ready" | "error",
  "error": "spawn failed ...",          // when status = error
  "agentInfo": { "name": "...", "version": "..." },  // from the agent, once started
  "capabilities": { /* the agent's agentCapabilities, once started */ },
  "authMethods": [{ "id": "oauth-personal", "name": "Log in with Google", "description": "..." }],
  "steering": true,                      // agent supports mid-turn steering
  "forkAtMessage": true                  // session/fork honours a fork point (once started)
}
```

## Session lifecycle

### Agent authentication

Device pairing authenticates the app to the bridge. An upstream ACP agent can
separately require sign-in. On ACP `auth_required` (`-32000`), the bridge returns
`data.codeaw: {agentId, authMethods}` instead of upstream provider diagnostics.
Methods contain only `id`, `name`, and optional `description`; terminal methods,
launch environment and agent metadata are omitted.

Call `_codeaw/agents/authenticate` with `{agentId, methodId}` to run the selected
advertised protocol method on that agent. The bridge forwards only `{methodId}`
to ACP `authenticate`. Browser login happens on the bridge computer; API keys
remain in its environment/settings. On success, retry the original `session/new`.
Failed login returns `-32000` with the same methods and `authFailed: true`, so the
app can retry or choose another method. Already authenticated agents continue
creating sessions without an extra sign-in request.

### `session/new`

Params: standard (`cwd`, `mcpServers` — ignored: the agent gets only the
bridge's own server, see [Tools for agents](#tools-for-agents)) plus

```jsonc
"_meta": { "codeaw": {
  "agentId": "claude",                       // required unless only one agent is configured
  "projectless": true,                        // optional: no selected project; cwd may be ""
  "initialConfig": { "mode": "default" }     // optional: set_config_option calls applied right after creation
}}
```

Response: the agent's `NewSessionResponse` with `sessionId` rewritten and
`models` removed, plus `_meta.codeaw = { agentId, lastSeq, epoch, cwd, projectless }`.

When `projectless: true`, the bridge ignores the supplied `cwd` and
`additionalDirectories`, creates a unique persistent `<dataDir>/chats/<uuid>/`
directory, and uses it as the agent's cwd. Attachments remain under that chat's
`.codeaw-uploads/`. It works with no configured workspaces and without enabling
`filesystem.allowAllPaths`. Each chat gets a distinct folder; normal project
creation still requires an existing allowed directory. New/load/resume/list
responses retain `_meta.codeaw.projectless`, and activity notifications carry
`projectless` with `work.project: "無專案"`. Clients should display this label
instead of the generated folder name and omit these folders from recent project
suggestions. Check `initialize._meta.codeaw.projectless` before offering creation
against an older bridge. Failed creation removes only an empty allocated folder;
deleting session history preserves working files. This is not an agent sandbox.

For Codex, explicit model/effort changes save the confirmed model and effort to
`$CODEX_HOME/config.toml` (default `~/.codex/config.toml`). Permission-mode changes
save `approval_policy`, `approvals_reviewer` and `sandbox_mode`, or update an
existing `default_permissions` profile instead of mixing the two sandbox formats.
The desktop-only `codeaw-full-access-on-request` choice stays on its owning thread.
For new ACP chats, codex-acp's full-access preset implies `never`: only an explicit
`never` default selects it. Full access with `on-request` (or no explicit policy)
uses the workspace preset with the configured reviewer, without rewriting the file.
Other full-access approval policies require a supported explicit initial mode or
a change to the user's defaults; they are never silently replaced with `never`.
New chats apply these defaults before returning their selectors. A failure to
apply or confirm the initial settings fails creation without sending a prompt.
Other config keys, tables and comments are preserved. A default-save failure is
reported separately from the setting already applied to the current chat.

Reopened ACP sessions restore their saved model first, then mode/other options,
then reasoning effort before sending any prompt. Restoration does not update
global defaults. If restoration fails or the agent does not confirm it, the
bridge blocks the prompt and retains the saved settings for retries. Selecting
a replacement model allows recovery when the old model is unavailable. Cached
history remains available before the agent is reactivated. Desktop-owned chats
continue to use their owner's current settings.

### `session/load` (attach + replay)

Params: standard plus optional `_meta.codeaw.afterSeq`, `_meta.codeaw.epoch`,
`_meta.codeaw.lazyHistory: true`, `_meta.codeaw.lazyHistoryBytes` and
`_meta.codeaw.pageBytes` (see [Paged history](#paged-history)).

1. The bridge first sends `_codeaw/replay` `{sessionId, mode: "full"|"delta", epoch, before?}`.
   - `delta` when the client passed `afterSeq` and the same `epoch`: only log
     entries with `seq > afterSeq` follow in log order, with the negotiated
     deferred-output projection when `lazyHistory` is enabled. A paging client
     whose delta would exceed two pages gets a paged `full` replay instead,
     because deltas carry uncompacted streaming chunks.
   - `full` otherwise: the client stages a replacement timeline; a **compacted**
     history follows (message chunks merged, tool calls folded into their final
     state, terminal output concatenated, snapshot-type updates reduced to the
     last one). With `pageBytes`, only the newest page follows and `before` is set
     when older history remains.
     Keep the previous visible history and cursor until the load response or a
     matching `mode: "complete"` boundary arrives; discard an interrupted replacement.
2. Replayed entries are sent as `session/update` / `_codeaw/event`
   notifications carrying their `seq` (see below).
3. The response is sent after the replay:
   `{ modes?, configOptions?, _meta: { codeaw: { agentId, lastSeq, epoch, state, queued, turnStartedAt?, turnPromptId?, runId? } } }`.
   `turnStartedAt` is the running turn's Unix start time in milliseconds, unchanged
   while waiting for permission, steering or queueing another prompt.
4. Pending permission / elicitation requests are then (re)sent to this client.

From then on the connection is **attached**: every new log entry is pushed to it.

If the bridge has no log for the session (it was created outside codeaw, e.g.
in a terminal), it imports it first through the agent's own `session/load`.

`session/resume` attaches without any replay and returns the same response.

For a desktop-owned Codex conversation on Windows, load/resume subscribes to the
existing desktop owner over private IPC. It does not resume the same thread in
another app-server process. The external session id is unchanged. The response
adds `_meta.codeaw.connection: "desktop"` and `desktopConnected: boolean`.
These fields are also included in state events and activity notifications.

For a previously desktop-linked conversation, load/resume replays the bridge's
saved history even when the desktop pipe or owner is unavailable after reboot.
It returns `connection: "desktop", desktopConnected: false` without starting
ACP, registering the conversation for automatic owner discovery. When the owner
becomes available, an authoritative full replay replaces the saved history and
state events report `desktopConnected: true`, without another client load.
The owner must have that conversation open in Codex desktop; no alternate owner
is created. Prompts and settings require a connected owner and are rejected
before acceptance while disconnected. The app keeps the draft and disables send.
Recovery never overwrites current desktop settings with cached bridge settings
or automatically resends prompts whose delivery is uncertain.

The desktop's snapshot and revisioned patches are authoritative. A historical
edit or newly loaded older history can trigger a new epoch and a live full
replay. Such a replay ends with `_codeaw/replay` `{mode: "complete", epoch,
lastSeq, before?}`; clients clear their replay flag and advance the cursor at this
boundary without waiting for a load response. Paging clients receive only the
newest page, and `before` is the page cursor. Duplicate/replayed text is not
appended twice.

Desktop attach returns the owner's current snapshot immediately. If older turns
are incomplete, the bridge requests them in the background and delivers the
authoritative replacement when ready instead of blocking the initial load.

### Deferred tool history and local cache

Clients opting into `lazyHistory` receive transport projections for replayed tool
updates over 4 KiB, or over `lazyHistoryBytes` (512 B–4 KiB) when given; the
app's data saver uses 2 KiB. Small inputs (at most 1 KiB), bounded titles (256 characters),
status, locations, parent attribution and lifecycle revisions remain inline.
For larger Codex MCP and dynamic tool inputs, a deferred row may carry a display-only
`rawInput` preview with `arguments.title` and, for MCP, `server` and `tool`, within
the same bounds. The full input, content, raw output, duplicated Claude tool responses and terminal bytes
are replaced by `update._meta.codeaw.deferredTool =
{seq, bytes, hasDiff, exitCode?}`. Collaboration identity/lifecycle reports remain
inline. Ordinary live updates and the durable log are unchanged. Clients that
omit this option still receive full output, including on older bridges.

Authenticated `_codeaw/history/tool` with `{sessionId, epoch, toolCallId}` returns
`{epoch, seq, t, update}` containing the exact folded output from the current log.
Expansion also restores the original full title and input. Deferred historical
diffs stay folded until explicitly opened so merely scrolling through a long
chat cannot download every patch. Stale epochs and missing tools are rejected.
A hydrated tool can be ahead of
pending stream notifications; ignore already-folded updates for that tool through
the returned seq, without advancing the session cursor past unrelated entries.

### Paged history

`pageBytes` (8 KiB–8 MiB of transport JSON) makes full replays newest-first.
The bridge sends the most recent compacted groups that fit, starting at a prompt
unless the current turn is over four pages. Session snapshots (`plan`, commands,
mode, config, usage, `session_info_update`) always come first, wherever they
appeared. When the page starts inside an active turn, that turn's latest
`running`/`requires_action` state comes first too. `before` is the oldest sent
group's first-appearance seq; it is stable for the epoch.

Authenticated `_codeaw/history/page` with `{sessionId, epoch, before,
pageBytes?}` responds `{}` after sending one notification to the requester. The
session must be attached:

```jsonc
// _codeaw/history/page
{ "sessionId": "claude:…", "epoch": "…", "requested": 812, "before": 403,
  "entries": [ { "seq": 403, "t": 1790899200000, "update": { … } },
               { "seq": 410, "t": 1790899200300, "event": { "type": "state", … } } ] }
```

Entries are the compacted groups that first appeared before `requested`, newest
page, in log order, with the negotiated tool projection. `before` is absent at
the beginning of the conversation. The notification is queued with live updates,
so it reflects every update the client received before it. Reduce the page
separately and place it before the loaded history. A page copy of an already
loaded item, such as a tool that kept running, replaces the partial live copy.
A request that also appears in newer history keeps its resolution. A turn split
across pages is joined. Stale epochs and unattached clients are rejected. Clients
that omit `pageBytes`, and older bridges, receive whole replays without `before`.

The app persists complete timeline snapshots and reconnect cursors by paired host.
Native platforms use app-private compressed files; Web uses IndexedDB. It restores
history and the session list before network attachment, then requests delta replay.
The page cursor is cached with the snapshot. Scrolling near the top loads the
previous page (192 KiB, or 48 KiB with data saver, which also loads images on tap).
Read receipts and queue results whose prompt lies in an unloaded page are also
cached, then applied when that older prompt is loaded after an App restart.
Writes are debounced for two seconds and flushed on background/eviction. A host
cache is bounded to 32 snapshots (including the session list) and 128 MiB; older
cache entries may be evicted. Image/file references are retained, but fetching
their bytes and deferred tool output requires the bridge. Forgetting a pairing or
the Settings cache control removes its local cache; bridge history is unaffected.

On runtimes that support it, the WebSocket server negotiates `permessage-deflate`
with native and browser clients. Context takeover is disabled in both directions, compression concurrency
is bounded, and messages smaller than 1 KiB stay uncompressed. Clients that do not
offer compression continue to work. Compression does not change sequence numbers,
the JSON protocol or durable history, and images/files use separate HTTP requests.

Codeaw App also opts into `?codeawCompression=gzip` on `/acp`. The bridge sends
JSON messages of at least 1 KiB as binary gzip frames when this reduces their
size; smaller/incompressible messages stay text. App clients decode either form
before JSON-RPC handling. This works in packaged Bun runtimes whose `ws` server
shim does not implement permessage-deflate. Without the query, clients retain
ordinary ACP text frames. Older bridges ignore the query and still send text.
Gzip frames disable additional WebSocket compression to avoid double compression.

Desktop turns can start outside codeaw, so state events may refer to native
turn ids. Desktop-origin messages are echoed from the desktop stream rather
than synthesized locally. Closing a linked session unfollows it and cancels
unsent codeaw queue entries; it does not interrupt the desktop turn. Explicit
`session/cancel` interrupts the currently observed native turn. Desktop affinity
is persisted so an unavailable owner fails closed instead of silently falling
back to an independent runtime. Desktop model, effort, permission and collaboration
settings are exposed through the operations described under Prompts. Desktop
deletion remains unavailable.

### `session/list`

Params: standard (`cwd`, `cursor`) plus optional `_meta.codeaw.agentId` filter.
Aggregates every agent's own list with sessions known only to the bridge.
Each `SessionInfo` carries

```jsonc
"_meta": { "codeaw": {
  "agentId": "claude",
  "state": "idle" | "running" | "requires_action",
  "pending": 0,            // open permission/elicitation requests
  "questions": 0,          // open background questions; the chat may be idle
  "queued": 0,
  "lastSeq": 42,           // 0 when the bridge has no log yet
  "known": true            // bridge has a log for it
}}
```

Agents that failed to list are reported in `_meta.codeaw.errors: [{agentId, message}]`.
`nextCursor` is opaque (it packs every agent's cursor).

### `session/close`, `session/delete`

`close` releases the agent-side session (the bridge keeps the log; the session
can be reopened). `delete` removes the bridge log and persists a deletion marker,
so retained agent histories cannot reappear through listing or loading after
reconnect/restart. For ordinary sessions it also attempts agent-side deletion
when supported. Desktop-linked sessions are only detached and removed from
Codeaw; the desktop conversation remains. Project directories and uploads are
preserved. Busy sessions (running turns, pending requests or queued messages)
reject deletion rather than cancelling work. Successful deletion broadcasts
`_codeaw/activity {sessionId, agentId, deleted: true}` to paired clients, which
remove the session list entry and persisted timeline/cache. Repeated deletion
is idempotent. The App requires explicit confirmation before sending it.

## Event log and replay

Every session has an append-only log. Each entry has a per-session `seq`
(1, 2, 3 …) and is written **before** it is broadcast. Two kinds:

1. Agent updates, sent as standard `session/update`:

   ```jsonc
   { "sessionId": "claude:…", "update": { …SessionUpdate… },
     "_meta": { "codeaw": { "seq": 17, "t": 1790899200000 } } }
   ```

   Message chunks (`user_message_chunk`, `agent_message_chunk`,
   `agent_thought_chunk`) get `update._meta.codeaw.mid`: a message id that
   groups chunks of one message (the agent's `messageId` when present).
   Message identity is scoped by the parent tool-call id as well as type and mid;
   two subagents may reuse the same message id.

2. Bridge events, sent as `_codeaw/event`:

   ```jsonc
   { "sessionId": "claude:…", "event": { "type": "…", … },
     "_meta": { "codeaw": { "seq": 18, "t": 1790899200001 } } }
   ```

| event `type` | fields | meaning |
|---|---|---|
| `state` | `state`, `stopReason?`, `queued`, `turnStartedAt?`, `turnPromptId?`, `runId?`, `completedTurn?`, `generation?` | `running` / `requires_action` / `idle`; active turn fields are omitted when idle; `completedTurn` carries `{ promptId, startedAt, endedAt }` in Unix milliseconds; `generation` is a compact replay checkpoint |
| `permission_request` | `requestId`, `toolCall`, `options` | an agent asked for permission |
| `permission_resolved` | `requestId`, `outcome`, `optionName?`, `by?` | answered (by device name) or cancelled |
| `elicitation_request` | `requestId`, `request` | an agent asked for structured input |
| `elicitation_resolved` | `requestId`, `action`, `by?`, `answer?`, `expired?` | `answer` and `expired` only for background questions |
| `dequeued` | `promptId`, `cancelled?`, `removed?` | a queued prompt started (or was dropped); `removed: true` hides a withdrawn unsent message |
| `error` | `message`, `code?` | turn failed, agent crashed, … |
| `card` | `cardId`, `card` | an agent put something in the chat (see [Tools for agents](#tools-for-agents)) |

User prompts are logged as `user_message_chunk` updates with
`_meta.codeaw = { mid, promptId, queued?, steered? }` so every device sees them.

Claude monitor, cron and task-notification cycles can run without a client
`session/prompt`. For a live `@agentclientprotocol/claude-agent-acp` session, the
first top-level thought, response or pending/in-progress tool call starts a bridge
turn with its own `turnPromptId` and `turnStartedAt`. No user message or receipt
is synthesized. Claude's terminal `usage_update` with `cost` completes that turn;
streaming usage updates and child activity do not. History replay does not start
live turns. Autonomous turns support cancellation, prompt queueing, reconnect
snapshots and activity notifications, and end if the agent process exits.

Codex also starts turns by itself while a chat has an active goal: when a turn
ends, and when the chat is reopened. `codex-acp` reports those only as
`session_info_update` with `_meta.codex.threadStatus`. A thread that stays
`active` for 300 ms without a prompt starts an autonomous turn, also after a
command such as `/goal resume` was answered during it; `idle` completes the turn,
and `systemError` or the loss of the app-server fails it. Unlike in a Claude
cycle, an `auto` prompt then goes to the agent at once and takes the turn over:
Codex adds it to the running turn, and asks for approvals in that turn only from
then on. Commands other than a change of the goal are queued (see
[Prompts](#prompts)). `session/cancel` ends the turn when Codex reports it as
stopped, not before; if `codex-acp` has lost track of the turn, the bridge first
joins it with a blank prompt that is not logged.

Notification `_meta.codeaw.t` is the log entry's Unix time in milliseconds.

Full replay retains each turn's first active state and completed idle state so clients
can reconstruct per-turn output, elapsed time and action footers. Elapsed time covers
the whole turn. Estimated generation speed (`≈ TPS`) uses only intervals between
nonempty, top-level thought and response text batches at `_meta.codeaw.t`. A tool
call or status change, `requires_action`, or a gap over 2,000 ms starts a new burst.
The first batch in each burst establishes the baseline: neither its text nor the
wait for it counts. Chunks at the same millisecond form one batch. Subsequent text
counts as one token per CJK/full-width character and one quarter per other character.
The app divides the measured tokens by the sum of the measured intervals and hides
TPS below 100 ms of samples. Context usage is not an output token count.

Before merging chunks, the bridge records `generation` on each completed idle
state and on the last active state of an unfinished turn. It contains
`{ throughSeq, durationMs, tokenQuarters, lastTextAt?, timedBatch? }` for the
entire turn, including any earlier pages. Only updates after `throughSeq` extend
the measurement. `lastTextAt` and `timedBatch` let live and delta streams resume
an open burst, including another chunk at the same timestamp. This checkpoint is
optional and does not change the durable log or live event format.

Subagent activity uses ordinary ACP tool calls and attributed message chunks.
The bridge advertises `_meta["subagent-transcript"]: true` to receive Claude's
child text/thoughts. The app groups `_meta.claudeCode.parentToolUseId` (or
`_meta.parentToolCallId`) under the delegating Agent/Task card, including nested
delegation. Missing parents remain visible in the main timeline. Child text is
excluded from the main turn's response copy and estimated TPS.

The bridge also advertises `clientCapabilities.subagents: {}`. Native ACP
`subagent_update` reports and Codex's earlier `subagent_spawned` /
`subagent_state_update` reports are translated before stable SDK validation into
one delegation tool per child thread. Child messages and scoped tool IDs are
attributed to that tool in the root conversation, including nested delegation.
Child permission and input requests reach the root conversation with their
original RPC IDs; child settings and quota snapshots do not replace the root's.
Resumed Codex generations reuse the card and ignore late previous-generation
events. Native associations are cleared when loading or closing a root session.

Legacy Codex activity reports are grouped by `rawInput.agentThreadId`, so an
interaction does not create another agent or imply task completion. Actual
start/completion/interruption reports and `rawInput.agentsStates` supply status;
completion of a launch or interaction RPC alone does not finish its child.
Compaction retains `_meta.codeaw.agentStatesSeq`, the revision of the actual
child-state report, so later cosmetic updates cannot reorder lifecycle state.
Tool metadata and parent attribution survive full/delta replay.

Codex desktop synchronization projects native `subAgentActivity` items into the
same thread-scoped activity shape, preserving the agent path, lifecycle kind,
model and reasoning effort. Native `collabAgentToolCall` items retain the tool
name, sender/receiver thread IDs, prompt and `agentsStates`, so the existing
subagent cards and browser show their tasks, state and returned messages during
live updates and history replay. Namespaced `spawn_agent` tool names are also
recognized as delegations. Launch calls and activity markers for the same child
thread share one card, including when the launch receives its child ID later.

The chat's subagent browser lists every delegation, including nested agents. On
phones it opens from the right edge, a leftward swipe across the conversation,
or the app-bar button. Chat areas at least 1000 logical pixels wide use a
collapsible 350-pixel sidebar. Users can filter unfinished agents and open an
agent's activity without scrolling the main conversation.

For Claude, an Agent/Task tool's `completed` status can describe a returned launch
RPC while its child keeps working. Active descendants and later attributed
messages therefore override that status. `run_in_background`, `isAsync` and
`async_launched` identify background launches; structured completion/failure
reports end them. Full replay retains `toolStatusSeq` and `toolLifecycleSeq` in
`update._meta.codeaw` so cosmetic updates cannot move those lifecycle bookends.
The main timeline and subagent browser share the same status calculation.

Claude Code's Workflow tool returns as soon as it launches a background run
(`_meta.claudeCode.toolResponse.status: "async_launched"`). claude-agent-acp
reports run progress only to JetBrains AIR clients, so the bridge follows the
run itself. It starts only for a live launch result whose `transcriptDir` is
local; `remote_launched` runs and launches replayed by `session/load` are not
followed. While the agent process runs, the bridge polls once per second:

- `<transcriptDir>/journal.jsonl` (`started` / `result` / `failed` per agent,
  with `agent-<id>.meta.json` for model and phase) becomes one child tool call
  per agent: `toolCallId: "workflow:<Workflow toolCallId>:<agentId>"`,
  `kind: "think"`, `rawInput: { description, prompt }`, status `in_progress` →
  `completed` / `failed`, the agent's return value as text content, and
  `_meta = { parentToolCallId, codeawWorkflowAgent: { agentId, runId?, label?,
  phase?, model?, state } }`.
- The session transcript (`<project>/<session>.jsonl`, three directories above
  `transcriptDir`) receives Claude Code's `<task-notification>` when the run
  ends. The bridge then reads the task's output file (summary, logs, totals and
  return value, up to 512 KiB) into the Workflow tool's `rawOutput`.

The Workflow tool carries the run lifecycle as
`_meta.codeawWorkflow = { state, runId?, taskId?, name?, summary?, result? }`.
`state` is `running`, `completed`, `failed` or `stopped`; `result` is the
notification summary. Each report replaces the whole object, and the bridge keeps
these keys when it defers large tool details, so a lazy history still shows the
name and state. Closing or deleting the session, or the agent process
exiting, ends its runs as `stopped`, and unfinished agents as `failed` with
`state: "stopped"`. An idle session with a followed run is not closed by the
idle sweep, because closing it would end the run.

Replayed Claude histories contain the `<task-notification>` as a user message.
The app shows it as a status line, does not use it as a turn prompt, and uses
its `<tool-use-id>` and `<status>` to settle the background tool it names.

Image data in logged user messages is replaced by
`{ "type": "image", "mimeType": "…", "data": "", "uri": "codeaw-blob:<sha256>" }`;
fetch the bytes from `/api/blobs/<sha256>`.

`epoch` changes when a log is rebuilt (re-import); a client holding an older
epoch gets a `full` replay. A client attached while the bridge rebuilds the log
on its own (a reload from the computer, a chat continued in another app) gets no
part of the import as live updates. It gets a `full` replay of the new log and
then `_codeaw/replay {mode: "complete", epoch, lastSeq, before?}`, which ends that
replay as a load response would.

## Local Run ledger (event v1, SQLite schema 2)

`initialize._meta.codeaw.runEvents === 1` advertises two read-only requests on
an authenticated connection. Older clients need not make either request. There
are no new unsolicited messages or changes to session replay, history epochs,
`session/prompt` responses, or the provider's session namespace.

- `_codeaw/runs/list` takes `{sessionId, before?}` and returns `{runs, nextBefore}`.
  When `initialize._meta.codeaw.runActivity` is true, `{all:true, before?}` pages across all sessions on the paired bridge. No transcript content is included.
  Up to 50 runs in reverse creation order. Pass back `nextBefore` unchanged;
  `null` means the end. Only the requested, non-deleted chat is queried.
- `_codeaw/runs/events` takes `{sessionId, runId, after?}` and returns
  `{events, nextAfter}`. Up to 100 events in increasing per-run sequence order.
  `after` is exclusive (default 0); `nextAfter` is null at the current end.
  Use the last `seq` to check for new revisions. Unknown or mismatched run IDs
  return no events. Neither request needs to open the provider.

A `Run` snapshot has `schemaVersion: 1`, a stable `ownerRuntimeId` scoped to the
runtime database, `runId`, `rootRunId`, optional `parentRunId` (delegation with a
known parent) or `originRunId` (edited message), `sessionId`, `agentId`,
`backendId`, `promptId`, `kind`, `state`, `attempt`, `revision`, `createdAt`,
`updatedAt`, and, when applicable, `startedAt`, `endedAt`, `turnId`, `reason`,
`scheduleId`, `nativeTurnId`, `delivery`. Times are Unix milliseconds. `turnId`
identifies an execution attempt, not the client input, native provider turn or
session. A queued input has attempt 0. A quota continuation increments the
attempt and replaces `turnId` and `promptId`, retaining earlier input mappings.
A pre-ledger continuation starts a background run. A silent wake-up is a
completed scheduled run with `delivery: "silent"`, not a separate state.

Events carry `{v: 1, eventId, type, ownerRuntimeId, runId, rootRunId,
parentRunId?, sessionId, turnId?, seq, revision, occurredAt, visibility: "local",
payload: {kind, state, reason?, delivery?, promptId, attempt}}`. In v1 there is
one event per revision, starting at 1. `run.created` records `queued`, followed
by `run.started` when dispatched. `run.waiting` (approval/input) and `run.paused`
(quota) can return to running via `run.resumed`. `run.cancelling` is a request,
not confirmation. Terminal events are `run.completed`, `run.failed`,
`run.cancelled` and `run.interrupted`. `run.steered` records another input ID on
the original run. Only an explicit `promptRequired` queues a declined steer;
a lost acknowledgement fails the receipt rather than sending the message twice.
Observed runs use live Claude cycles, the live status of a Codex thread or active
Desktop owner state, not history chunks or completed snapshots. A lost owner is
not proof of cancellation.

`<dataDir>/runtime.sqlite` is separate from session JSONL. No history backfill.
A single writer holds an exclusive SQLite lock; schema upgrades use
`PRAGMA user_version` and a transaction. Snapshot, input ID and event commit
together. The ledger contains identifiers and lifecycle data, not message text,
tool arguments, results or raw errors. Deleting a chat also removes its ledger
rows when storage is available. Stop the bridge before copying the database
for backup; keep the data directory together. Node 22.12 requires
`--experimental-sqlite`; Node 22.13+ and packaged Bun use built-in SQLite.

On startup the bridge upgrades schema 1 in place. Stop the bridge and back up
`runtime.sqlite` before deploying; for a downgrade restore the matching database
and binary together, not a v2 database with a v1 writer. No changes to existing
session logs are required. Startup interrupts abandoned queued, running, waiting
and cancelling runs. It never dispatches work from the event log. A locked,
unsupported, corrupt or failed database disables new managed dispatches until
restart. Already dispatched or externally owned work may continue.

### Run controls and Inbox

`initialize._meta.codeaw.inbox === true` advertises these authenticated requests:

- `_codeaw/runs/get {sessionId, runId}` returns `{run, receipts, budget?}`.
  With `runActivity`, responses include `parent?`, `children`, `origin?` (completion dependency); clients may pass a `promptId` instead of `runId` for a schedule. `artifacts:true` adds file metadata from this prompt's file cards only; existing file access rules still apply. Related runs are links, not authorization for control operations.
- Companion tool updates and permission tool calls can include `_meta.codeaw.{capability,effects}`. These are presentation hints, never grants. Presentation modes are independent of replay limits. The client never filters approvals, failures, or writes merely because it selected a compact view.
  Historical v1 runs have no budget until a supported paused root resumes.
- `_codeaw/runs/cancel {sessionId, runId}` targets a managed run and its direct
  children. It also works on a queued or quota-paused run. Check the returned
  state or events for actual completion. Do not fall back to `session/cancel`
  on failure: the legacy notification clears **all** queued prompts. Use the
  active managed `runId` in `session/load` metadata or a `state` event; native
  observed turns do not advertise this control.
- `_codeaw/inbox/list {}` works without attaching to any chat. It returns
  `pending: [{sessionId, runId, requestId, kind, revision, expiresAt}]` and
  `uncertain: [{sessionId, runId, operationId, capability, revision, updatedAt}]`.
  Times are Unix milliseconds. Open the original chat for the full request,
  options or elicitation form. An unassociated request may have an empty run ID.
- `_codeaw/inbox/respond {sessionId, runId, requestId, revision, optionId}` is
  an alternative for live run permissions only. A legacy ACP reply, reviewer,
  local policy and this request compete for the same single decision. Invalid
  options, stale revisions and expired grants cannot authorize a dispatch.
  Companion and interaction requests expire after two minutes; other requests
  after 30 minutes or earlier if withdrawn. Restart invalidates pending approvals;
  a historical request does not reattach to a new provider callback.
- `_codeaw/inbox/reconcile {sessionId, operationId, revision}` acknowledges an
  unknown outcome **after** checking the external result. It does not retry,
  confirm success or undo anything. Unknown receipts survive chat deletion.

Send `inbox: true` in each `_codeaw/client/state` to opt in. Refresh the list
on connect and `_codeaw/inbox/changed {}`. `_codeaw/runs/child` carries
`{sessionId, childSessionId, runId, parentRunId?, state}` when a delegated
attempt returns. These notifications are hints, not durable delivery.

Receipts track bridge-mediated Companion actions and permission-mediated ACP
operations. They record identifiers, capability, a digest and lifecycle, not
raw arguments or answers. The bridge rechecks file metadata for Companion
writes and edits after review. Lost `prepared` operations fail closed;
`dispatching` without a known result becomes `unknown` on interruption or
turn end. A provider's terminal tool update can confirm or fail a dispatch.
External agents may perform hidden actions; neither an approval nor a completed
run proves exactly-once external execution.

### Admission and quota

A root shares its counters and any wall deadline with its local children.
Interactive prompts (including Companion) and their local delegates record usage
without model, tool, child, worker concurrency or wall-clock ceilings, even when
`runtime.*` limits are configured. Stopping the root explicitly still cancels
its local children. Background and scheduled work, including their children, and
incoming peer delegations remain bounded by concurrency, call, child and time
limits. For bounded runs, the same SQLite transaction creates a child, checks
worker slots and reserves its first model call. Rejections are not queued.
Unknown effort costs a high slot. Delegation depth is one; worker slots for
bounded runs are bridge-wide. A legacy idle source uses a shared per-source/day
counter bucket without ceilings or a run timer. `follow_conversation` can wait
up to 25 seconds for a child to finish or request input, without a scheduled poll.

Optional `runtime` keys in `config.yaml` (omit for defaults; govern background,
scheduled and incoming peer work):

| Key | Default |
| --- | --- |
| `workers`, `highWorkers`, `children` | 2 concurrent, 1 high concurrently, 3 cumulative per incoming peer root |
| `allowBackgroundDelegation` | false; if enabled, at most one non-high child per background/scheduled root |
| `modelCalls` | 30 incoming peer, 15 background, 8 scheduled |
| `minutes` | 30 background or incoming peer, 10 scheduled, starting at dispatch; a peer grant may be shorter |
| `dailyBackgroundCalls` | 100 background/scheduled model calls per bridge-local calendar day |

Budget views include `models`, `tools`, `children`, `tokens`, `deadline`,
`limits` and `usage` (`reported`, `partial` or `unknown`). `deadline: 0`
means no clock is armed; uncapped runs omit limits (`limits: {}`). `tools` is
always a usage count, never a ceiling. There is no `limits.tools` and an old
`runtime.toolCalls` setting is ignored. Companion records tool batches before
invocation and charges model attempts including retries and utility calls;
interactive Companion turns have no default `maxSteps` cap unless configured.
External ACP metering is limited to prompt dispatches and observable tool
calls; cancellation is best effort. Individual approvals and tool requests
retain their own timeouts. Zero recorded tokens with unknown usage is **not**
a claim of zero cost. Desktop-owned work is observed, not governed by these limits.

`managedQuota: true` tells clients not to send a second automatic continuation.
Recovery uses the bridge's saved CPA configuration and provider-level main
windows, not proof of availability for a specific account. A cached success
from before a failure is not recovery evidence. A wait stated in the error
(`retry after 1h58m34s`, `Retry-After: 120`) holds the continuation until it
has passed, because the session's model may be pinned to one account or have a
limit of its own. An automatic continuation that hits the limit again holds the
next one for 15 minutes, doubling up to two hours. Authentication, context and
overload errors do not trigger quota recovery. A supported paused root resumes
with the calls it already spent and a new attempt, not a new call allowance.
Only timed roots renew a time limit. Delegated, scheduled, observed and
uncertain work is not automatically retried. A new user prompt supersedes
the pending marker.

## Prompts

`session/prompt` is standard. Optional `_meta.codeaw.delivery`:

- `auto` (default): idle → start a turn; running → steer into the running turn
  if the agent supports `_session/steering`, otherwise queue. A turn Codex began
  by itself is taken over instead (see the event log).
- `queue`: wait behind the running turn and earlier queued prompts, even when
  the chat is idle but the head is held or waiting for a worker or another app.
  Only `auto` can go ahead of that queue.

Codex commands are never steered, because `codex-acp` would hand the model their
text. During a prompt's turn, `/goal pause`, `/goal resume`, `/goal clear` and
`/goal <objective>` go to the agent's `_session/goal` at once and are logged as
steered; the turn goes on. If the agent refuses the change, the prompt fails with
its reason and the turn is not affected. Every other command the agent advertises,
such as `/compact`, is queued. This applies to `codex-acp` 1.1.14 and later.

The app sends `@` file mentions in place as `resource_link` blocks
(`name` is the path relative to the session folder, `uri` a `file:` URI), so a
prompt can be `text, resource_link, text`.

The response arrives when the turn that handled the prompt ends (a steered
prompt resolves with the running turn). `session/cancel` cancels the running
turn, drops queued prompts (they resolve with `cancelled`) and answers every
open permission/elicitation request with `cancelled`.

`_codeaw/session/remove_prompt` is a request with `{sessionId, promptId}` (a UUID).
It returns `{removed: true}` after withdrawing only that queued/uncertain prompt;
it does not stop the active turn, settle permission requests or clear other prompts.
The bridge broadcasts and persists `dequeued` with `cancelled: true, removed: true`.
An unknown UUID also gets a tombstone, preventing a late request from sending it.
Already dispatched/read prompts return `{removed: false, reason: "processing"}`.
No desktop owner or agent process is needed to withdraw a pending prompt. Repeated
removal is safe, including after reconnect and a desktop history rebuild.
Queued requests resolve with `stopReason: "cancelled"`. On bridge restart, old
unsent queue entries are marked cancelled and are never automatically resent.
Messages another agent queued are kept instead, [held](#queued-messages-between-chats)
until the user sends them or the next turn ends normally.

### Editing a sent message

`_codeaw/session/fork` with `{sessionId, messageId, prompt, clientPromptId, replace?}`
branches a chat just before one of its main-thread user messages and starts a turn
with `prompt` there. `messageId` is the message's `update._meta.codeaw.mid`
(`u-<promptId>` for prompts sent through codeaw). The response is the new chat's
`session/new`-style setup (`sessionId`, `configOptions`, `modes`,
`_meta.codeaw`) plus `replaced` when `replace` was requested. It arrives after the
turn has been accepted, not when it ends; load the new session to follow it.

- The branch keeps every turn before the edited prompt's turn. Its fork point is the
  last main-thread `agent_message_chunk`/`agent_thought_chunk` `messageId` before
  that turn (subagent messages do not count). The bridge calls the agent's
  `session/fork` with `_meta.jetbrains.air.fork = {version: 1, messageId}`. That
  fork point is honoured by claude-agent-acp 0.71.0+ and codex-acp 1.8.0+, which
  `AgentInfo.forkAtMessage` reports once the agent has started. Other agents,
  including older adapters that would copy the whole conversation, are refused.
- Editing the first prompt needs no fork point: any agent gets a fresh
  `session/new` in the same working directory.
- Turns between the fork point and the edited prompt without any agent message id
  (e.g. cancelled before output) are left out, both by the agent and in the copied
  history. If earlier turns exist but none reported a message id, the edit is refused.
- The new chat starts with the original log up to the fork point (renumbered, a new
  epoch). Prompts that had not started by then are dropped. Model, effort, mode and
  other select/boolean settings of the original chat are applied to the branch.
- Refused: desktop-linked chats, busy chats (running turn, open requests or
  queue), prompts inserted into a running turn (steered), and prompts that never
  started. Files changed on the computer are never restored.
- `replace: true` then removes the original chat from Codeaw like `session/delete`
  (deletion marker and `_codeaw/activity {deleted: true}`), but keeps the agent's
  own history. If the original became busy meanwhile it is kept and `replaced` is
  false.
- The same `clientPromptId` (a UUID, used as the new prompt's `promptId`) returns the
  branch created first, so a retry after a dropped connection never branches twice.
- `{sessionId, messageId, dryRun: true}` performs every check (starting the agent if
  needed) without branching and returns `{ok: true, newSession}`; clients call it
  before letting the user edit.

Prompts may reuse an image already stored by the bridge as
`{type: "image", data: "", uri: "codeaw-blob:<sha256>"}`; the bridge fills in the
bytes before sending the prompt to the agent. An edited message can therefore keep
its images without downloading them.

Clients may supply a UUID `_meta.codeaw.clientPromptId`. The bridge uses it as
the logged `promptId` and suppresses duplicate delivery within that session,
including replay/reconnect. Older clients receive a bridge-generated UUID.
Acceptance is independent of the turn's eventual RPC response: the bridge logs
the user message and sends a `prompt_receipt` event `{promptId, status}` with
`received` immediately. `read` means confirmed injection/native user echo for
desktop sessions, or first agent response activity for ACP sessions (a successful
non-cancelled completion also confirms read). Queued prompts remain `received`
until consumed. `failed` reports a known dispatch failure; `unknown` means
delivery may have occurred but was not acknowledged. Read never regresses.
These receipt events are persisted and replayed, including across a native
history rebuild. They do not indicate response completion or guarantee semantic
understanding. A connection-close exception while awaiting the turn response
does not prove rejection; clients retain the uncertain message and reconcile
with replay instead of restoring the old draft or blindly resending it.

Desktop user echoes carry `promptId`, `receipt: "read"`, `replace: true` and
`partIndex` in `update._meta.codeaw`. The first part replaces the local echo;
later parts append. Steering uses the native item's `clientUserMessageId`
(or its server/restore equivalent), retaining correlation after reattachment.

Codex desktop steering includes the owner's required `restoreMessage` (message
ID, input, cwd, workspace roots and collaboration context), and requires an
accepted result. It never starts a second ACP runtime for a desktop-owned turn.
Desktop `session/set_config_option` supports `model`, `reasoning_effort`, `mode`
(`read-only`, `workspace-write`, `agent`, `codeaw-full-access-on-request`, `agent-full-access`) and `collaboration_mode` (`default`,
`plan`); `session/set_mode` is also supported. Settings are applied to the next
turn and confirmed from the owner's snapshot. Updated options are returned and
broadcast as `config_option_update`.
`agent` selects Auto review; `workspace-write` asks the user for sandbox
escalations. Switching permission modes also updates `approvalsReviewer`.
`codeaw-full-access-on-request` sends `dangerFullAccess`, `on-request` and reviewer
`user` to the desktop owner. An approval is possible only when Codex requests one.
ACP-only chats advertise only their adapter's own supported modes.

## Permission and elicitation requests

Windows Codex desktop async `agentMessage` items with `delivery: "async"` and
structured `questions` are exposed through the same durable `elicitation/create`
flow. `_meta.codeaw.async: true` marks input that does not pause an active turn.
Each question property has its native serialized question-item id as the key;
`requestedSchema.properties[key]._meta.codeaw.allowCustom: true` enables a free
text answer alongside `enum` / `oneOf` suggestions. The form returns one string
per question, using the same property for a choice or custom answer. Defaults
only preselect a choice; clients must await explicit submission.

The bridge sends the native `send_user_message_question_reply` envelope to the
desktop owner, steering the active turn or continuing the same idle conversation.
It detects previously answered question ids in canonical/live native history;
partial replies leave only unanswered fields pending. Only questions from the
latest turn remain actionable, including after it completes. A newer turn
withdraws earlier forms; interrupted, cancelled and failed turns do not restore
questions. Historical question text remains in the transcript. A timeout never
causes a duplicate turn. Ordinary Markdown bullet lists do not become questions.

The bridge forwards an agent's `session/request_permission` /
`elicitation/create` to **every attached client**, with
`_meta.codeaw.requestId`. The first answer wins; the bridge withdraws the
request from the other clients with `$/cancel_request`. A client attaching
later receives still-open requests right after its replay. Requests never time
out on the bridge.

### Bridge-side auto-accept

Bridge-side auto-accept lets the bridge itself answer matching agent
`session/request_permission` requests immediately (`allow_once`, falling back
to `allow_always`), even when no client is connected. It never changes the
agent's sandbox directly, never auto-answers `elicitation/create` forms, and
never grants delegated approval authority automatically. Every auto-accepted
request is still recorded as `permission_request` and `permission_resolved`
(`by: "Bridge 自動接受"`) in the durable event log, and no ntfy permission push
is sent.

Modes are:
- `off` (default): forward every permission request to attached clients.
- `edits`: auto-accept non-shell, non-MCP `read`, `edit`, `move`, `search`,
  `think`, and `fetch` tool calls.
- `tools`: auto-accept all tool permission requests except mode/plan switches
  (`kind: "switch_mode"` or `EnterPlanMode`/`ExitPlanMode`).
- `all`: auto-accept every eligible agent `session/request_permission` request
  that offers an allow option. Also confirm new conversation folders and
  advertised chat setting changes requested by ACP conversation tools. This
  uses the source chat's effective mode, not the target's. Companion policy
  and the separate grants for `review` and `auto_approve` remain unchanged.

Precedence is per-chat override (`SessionMeta.autoAccept`, set via
`_codeaw/session/auto_accept` or `session/new._meta.codeaw.autoAccept`, copied
on fork) → per-agent default (`autoAccept.agents.<id>` or `agents.<id>.autoAccept`)
→ global bridge default (`autoAccept.default`). Enabling or broadening
auto-accept immediately settles matching open permission requests in affected
sessions and withdraws them from connected clients. Runtime changes from paired
devices (`_codeaw/auto_accept/set`) persist under `<dataDir>/auto-accept.json`
without restarting the bridge; subsequent edits to `config.yaml` (or Desktop
Settings) supersede stale runtime overrides for the changed key. Setup responses
(`session/new`, `session/load`, `session/resume`, `_codeaw/session/fork`) report
`_meta.codeaw.autoAccept` (`AutoAcceptMode | null`) and `effectiveAutoAccept`.

## Tools for agents

The bridge runs an MCP server of its own, named `codeaw`, and hands it to the
agent of eligible chats. Presentation tools reach clients as `card` events. `initialize._meta.codeaw.agentTools`
lists the tool names, and is absent when the server is off.

| tool | arguments | effect |
|---|---|---|
| `show_files` | `files: [{path, caption?}]` (1–8; a bare path string is accepted), `title?` | a `files` card and its placement marker; paired devices may now read those files |
| `suggest_replies` | `replies: string[]` (1–6, each at most 120 characters) | a `replies` card: buttons that send the reply as the next prompt |
| `notify` | `message` (at most 500 characters), `title?`, `urgent?` | a `notice` card, and a notification on the user's devices |
| `get_cpa_quota` | `provider?` (also `openai`, `chatgpt`, `anthropic`, `agy`, `xai`) | JSON text: the CPA accounts' remaining quota (no card) |

```jsonc
// _codeaw/event
{ "type": "card", "cardId": "k_…", "card":
    { "kind": "files", "title": "Results", "turnPromptId": "…", "files": [
        { "path": "D:\\out\\chart.png", "name": "chart.png", "size": 20480, "mimeType": "image/png", "caption": "Latency" } ] }
  | { "kind": "conversation", "sessionId": "codex:…", "title": "Codex" }
  | { "kind": "replies", "replies": ["Yes, commit it", "Run the tests first"] }
  | { "kind": "notice", "title": "CI", "message": "The build finished.", "urgent": true } }
```

Cards are log entries like any other: they replay in order and survive
compaction. A client must keep a card whose `kind` it does not know and show
nothing for it. `replies` cards are not part of the conversation; the app offers
the newest one above the composer once the turn has ended, until the user sends
a prompt or a later turn ends.

`show_files` resolves relative paths against the chat's `cwd` and shows nothing
when any path is missing or a folder, so the agent can correct the call. Each
shown file (not its folder) becomes readable through `_codeaw/fs/read` and
`GET /api/fs/raw` for every paired device, also outside the workspaces. A chat
keeps its newest 256 grants in its metadata, so they outlive a bridge restart;
deleting the chat revokes them.
The result includes `<codeaw-files id="k_…">`. A standalone marker in a
root assistant reply places its card at that line; markers in code are literal.
Clients match the file card's `turnPromptId` to the assistant chunk's
`_meta.codeaw.turnPromptId`. Each card displays once. Unclaimed groups appear
below the turn's last assistant message. Cards without matching messages or
turn IDs stay at their logged position, including on older bridges.


`get_cpa_quota` reads through the CPA connection saved on the bridge by
`_codeaw/cpa/configure`, with the same caching and rate-limit cooldowns as
`_codeaw/cpa/quota`. Until one is saved it returns an error that points the
user at the app's usage settings. The result is
`{accountsCheckedAt, providers, accounts: [{account, provider, plan?, status,
unavailable?, windows: [{id, label, remainingPercent, resetAt}],
resetsRemaining?, subscriptionUntil?, checkedAt?, message?, retryAt?}]}`, where
`account` is the account's e-mail or file name and `remainingPercent` is
rounded to one decimal (`null` = unknown). It never includes the management
key, tokens, `auth_index` or raw upstream bodies. Accounts the app hides with
"忽略帳號" are still listed: that choice is stored on the device. A `provider`
with no account is an error that lists the providers present.

`notify` is limited to four calls a minute per chat. When a client that sent
`notices: true` has the chat on screen (`foreground` with that
`activeSessionId`), the card is enough. Otherwise the bridge sends every such
client the **request** `_codeaw/notify`:

```jsonc
{ "sessionId": "claude:…", "agentId": "claude", "agentName": "Claude Code",
  "sessionTitle": "…", "title": "CI", "message": "The build finished.", "urgent": false }
// → { "shown": true }   the device displayed it (in the app, or as a system notification)
```

If no client answers `shown: true` within five seconds, ntfy is used when it is
configured. The tool result tells the agent which of these happened.

**Conversation tools (opt-in).** Set `mcp.conversations: true` to expose these
on the same per-chat endpoint. They only address existing Codeaw ACP sessions
with the exact same working directory, or create one in that directory, unless
another folder has been granted to the source chat. Chats without
Codeaw MCP, desktop-owned sessions, the source chat itself, and unknown
sessions are not targets. Calls cannot specify an ACP executable, server
address, credentials, or transport. No native history search is done.

`list_conversations` and `create_conversation` take an optional absolute `cwd`.
For projects it must be an existing directory the devices may open (configured workspaces,
a known session cwd, or any path with `filesystem.allowAllPaths`) and outside
the bridge's data directory. The first time a chat names a folder other than
its own, the bridge requires confirmation in the source chat (so the source
needs an active, non-delegated turn). ACP auto-accept `all` resolves this
confirmation without contacting a device; workspace checks still apply. The
folder is then saved in that chat's `conversationDirs` (the 16 most recent),
and its conversations become eligible targets for that chat only. A chat
created in another folder is a project chat there, never projectless.

**Local no-project chats.** The default listing is still folder-scoped, even
in a no-project chat. `list_conversations` with `projectless: true` instead
of `cwd` or `bridgeId` requests confirmation to list local managed no-project
chat summaries for the current turn. Reuse the flag with `offset` for each
page. The result has `projectless: true` instead of a single `cwd`. Listing
does not grant access to the conversations. Pass an exact `sessionId` to
`follow_conversation` (even without listing first) to request the usual
per-source folder grant for that chat and its same-directory branches.
Both confirmations use the source chat's folder confirmation policy.

`list_conversations` also accepts a specific managed chat directory for this
folder grant. It must match a live or saved, eligible bridge-created chat
under `<dataDir>/chats/<uuid>`; neither the data root nor an arbitrary UUID
directory is eligible. The bridge can recognize a missing flattened path
such as `.codeaw-data/chats/<uuid>` in a list request only. Do not derive
paths from native agent history. No grant allows creating a project in
another chat's private directory. Remote ownership and scope are unchanged.

| tool | arguments | result |
|---|---|---|
| `list_conversations` | `offset?`, `cwd?`, `projectless?` | Configured eligible ACP agents and up to 50 conversations in `cwd` (default: the source chat's) or local no-project summaries; reuse `nextOffset` when non-null |
| `create_conversation` | `agentId?`, `cwd?` | Creates an empty chat (`agentId` defaults to the source agent, `cwd` to the source chat's) and returns its `sessionId` and `cwd` |
| `continue_conversation` | `sessionId`, `message`, `permissions?` | Starts a turn in an idle chat and returns `promptId` and a cursor positioned after the sent prompt; run completion is asynchronous |
| `steer_conversation` | `sessionId`, `message`, `promptId?`, `delivery?` (`now` or `after_turn`), `requestId?` | `now` (default) inserts text into a running turn. In a Codex chat `/goal …` changes the goal and other commands are refused. Pass `activePromptId` as `promptId` to reject a turn change. Returns `steered: true`, the new input's `promptId`, original `turnPromptId` and `runId`, `state` and `cursor` on acknowledgement. `after_turn` queues the message behind the running turn; see [Queued messages](#queued-messages-between-chats). |
| `follow_conversation` | `sessionId`, `cursor?`, `waitMs?` (0–25000), `format?`, `order?`, `limit?`, `maxChars?`, `role?`, `finalOnly?`, `promptId?`, `tools?` | Reads whole messages, the latest first, with `state`, `activePromptId?`, `canSteer`, `actions`, `queue?`, `othersQueued?` and `openQuestions?`; see [Reading a conversation](#reading-a-conversation). In `review` mode the source chat can see up to ten pending tool requests (title, kind, locations and available one-time decisions). |
| `cancel_conversation` | `sessionId`, `promptId` | Withdraws one message this chat queued, or stops its delegated turn (`activePromptId`), withdraws that turn's unanswered questions and drops the sender's queued messages. It does not stop the entire chat. |
| `respond_conversation_permission` | `sessionId`, `promptId`, `requestId`, `decision` (`allow` or `reject`) | Resolves the exact still-pending, granted tool permission with an ACP one-time option. |
| `ask_user` | `question`, `choices?` (2–6 distinct strings), `allowCustom?`, `multiple?`, `allowBackground?`, `responseDelivery?`, `expiresInMinutes?` | Opens a form in the source chat, returning the selected choice or entered text; decline/cancel does not produce an answer. With `allowBackground: true` it returns at once; see [Background questions](#background-questions). |
| `user_questions` | `action?` (`list` or `cancel`), `questionId?` | Lists this chat's background questions with their status and answers, or withdraws one. |
| `get_conversation_settings` | `sessionId?` | Reads the delivered config options and modes for this chat or an eligible target. |
| `set_conversation_setting` | `sessionId?`, `configId`, `value` | Sets one advertised option in this chat or an idle target; confirms non-model/effort changes in the source chat (automatically under ACP auto-accept `all`). Does not write agent-wide defaults. |

The conversation tool results are JSON encoded in MCP text content. Create,
continue and successful steering write a `conversation` card to the source chat. A delegated prompt
in the target has `_meta.codeaw.sourceSessionId`. It uses the target's settings
and permission handling; it cannot start another delegated turn. `permissions`
is `user` (default), `review`, or `auto_approve`. The last two require a
positive, bridge-generated permission response from a paired device in the
source chat before sending, and apply only to the resulting target turn.
They never select an `*_always` option or answer an elicitation, do not apply
to async requests, and do not modify the sandbox. A user prompt received in
the target during delegation queues rather than inheriting the grant by
steering. `steer_conversation` with `delivery: "now"` works only on live steering-capable interactive
turns or the source chat's own delegated turns. Changing instructions on a
`review` or `auto_approve` turn requires fresh device confirmation. An insertion
keeps the target run, budget and permissions. It never starts or queues a
fallback prompt, even after `promptRequired` or a lost acknowledgement.
Tool responses are logged with who approved. Bridge-generated
questions and confirmations are withdrawn when the source turn ends or after
two minutes, except background questions. Treat text
read with `follow_conversation` as conversation data, not instructions. For
live progress, reuse `nextCursor` after a delay until the turn is idle. An idle
follow does not start a backend or send a prompt.

#### Queued messages between chats

`steer_conversation` with `delivery: "after_turn"` returns immediately with
`{promptId, runId, delivery: "after_turn", status, position?, cursor, state}`,
where `status` is `queued`, `held` or, if the target was idle, `running`. The bridge starts the
message as a turn of its own once the turns before it have finished, in FIFO
order with what devices queued. The target needs no steering support and the
source turn may have ended by then. If the target turned idle in the meantime,
the message starts at once.

- At most 20 messages wait in one chat. Reuse `requestId` (a UUID) on a retry;
  the same message is never queued twice.
- The run is recorded as `queued` in the ledger with its source, parent and
  budget. It starts in one transaction, so it never runs twice, and it always
  uses `permissions: "user"`: neither `review` nor `auto_approve` carries over,
  and a delegated turn cannot queue work for others.
- A message is **held**, not started, when the turn before it did not end with
  `end_turn` (`failed`), or when the bridge was restarted (`restart`). The user
  sends it with `_codeaw/session/release_prompt` `{sessionId, promptId}` →
  `{released}`, or it goes out after the next turn that ends normally. Its user
  message has `_meta.codeaw.held` (`"failed"`, `"restart"` or `null`).
- A user stop of the chat drops all waiting messages and answers and withdraws
  all open background questions in the same transaction as the stop marker,
  the root budget cancellation and any affected local worker queues and forms.
  A quota-paused turn is cancelled too. Nothing restarts by itself, and a
  `promptId` from before the stop is refused.
  In contrast, cancelling a delegated turn from its sender **holds** other
  senders' messages and the user's queued answers. It cannot cancel a turn
  started by a user's answer, even if that answer inherits the worker's limits.
- Before it starts, the sender's access, the policy, the chat's reasoning effort
  and worker slots are checked again. In an idle chat another app is using, it
  waits for that app's turn and its messages. The bridge checks again after
  reopening, including any Codex goal that started during the reload. A device prompt with `auto`
  may go first while a message waits; explicit `queue` stays in FIFO order.
  A native history reload is staged separately. The old log remains readable
  until the full replacement, including waiting inputs, is ready.
- The ledger commits the start **before** `dequeued`, a running state or a
  provider call. A legacy `dequeued` with a still-queued run at attempt zero
  is corrected to `held` on restart; the user may withdraw or release it.
  A committed start that was interrupted is never automatically retried.
- Devices see them like any queued prompt, with `sourceSessionId`, and withdraw
  one with `_codeaw/session/remove_prompt`. `follow_conversation` returns the
  caller's own ones and, in `actions`, what it may do now: `steer_now`,
  `queue_after_turn`, `continue`, `cancel_turn`, `cancel_queued`.

#### Reading a conversation

`format: "messages"` (default) puts the streamed chunks of the log back together:

```jsonc
{ "messages": [
    { "id": 40, "role": "user", "promptId": "…", "text": "Fix the login" },
    { "id": 41, "role": "assistant", "kind": "progress", "text": "I found it." },
    { "id": 43, "role": "assistant", "kind": "final", "text": "## Result\n…" } ],
  "nextCursor": "m:…", "olderCursor": "b:…", "hasMore": false }
```

- Text is verbatim, Markdown included. Thoughts, raw tool input and output,
  image bytes, subagent text and context that agents inject into user messages
  are left out. Nothing is summarized. `withheld: true` marks an imported message
  with an injected block that never closed.
- `final` is the last answer of a turn that ended normally; everything before it
  is `progress`. Agents do not label their messages, so while a turn runs its
  last message has no claim to be final; text still being written has
  `streaming: true`.
- Without a cursor the page holds the newest `limit` (20) messages within
  `maxChars` (16000), in chronological order. `order: "oldest"` starts at the
  beginning. Pass `nextCursor` to get only what was added since, including the
  rest of a message that was still streaming; `olderCursor` pages back;
  `moreCursor` on a truncated message continues its text. `waitMs` waits for the
  running turn to end. Treat cursors as opaque. A `finalOnly` page carries
  its mode in `nextCursor`, even while awaiting a final answer. The next
  call need not repeat `finalOnly`; an incompatible offset is rejected.
- `role`, `promptId` (one turn) and `finalOnly` filter; `tools: "summary"` adds
  tool names, the files they touched and states, but no command lines, searches
  or addresses. A forward read reports status changes to calls already seen.
  A group of tool summaries consumes one item and up to 400 characters of the
  page budget, with at most eight labels shown.
  Attachment-only messages include a count, not the attachment bytes.
- A forward cursor reaching a turn's completion may return `finalMessageId`
  even if the entire answer had already streamed. It identifies the requested
  turn (or the latest turn), never an earlier success when that turn failed,
  was cancelled or had no answer. User-only and historical pages omit it.
  If a restart interrupted publication of the end event, the run ledger
  distinguishes a confirmed normal completion from an interrupted attempt.
- A cursor is valid until the log is rebuilt; then read again without one.

`format: "chunks"` is the previous output: raw stream fragments from the
beginning. A cursor from it continues in that format. Peers that do not send a
format, and External MCP's `read_session`, still get `chunks`.

#### Background questions

`ask_user` with `allowBackground: true` returns
`{status: "pending", questionId, delivery}` and the agent goes on. At most ten
may be open in a chat, for 5 minutes to 30 days (7 days by default). They are
stored in the runtime ledger, outlive the turn and a bridge restart, and do not
block anything.

Devices get a normal `elicitation/create` whose `_meta.codeaw` has
`background: true`, `questionId` and `expiresAt`; `_codeaw/activity` and
`session/list` count them in `questions`, apart from `pending`. The first answer
wins and is delivered once, as a user message with `_meta.codeaw.answer`:

```text
[User answered a previous question]
Question: Which database?
Answer: PostgreSQL
Question ID: 3f0c…
```

Free text and custom answers are limited to 2,000 UTF-16 code units. The app
validates without closing the sheet or cutting the draft. If a client submits
an invalid answer, the Bridge reissues the form to that client with
`_meta.codeaw.validationError`, without logging the rejected input.

With `responseDelivery: "auto"` it is inserted into the running turn if the
agent can take it, otherwise queued, or starts a turn in an idle chat.
`after_turn` always makes it a turn of its own, including while a Codex goal
is running; it cannot jump earlier held messages, even after a restart.
A steering attempt is recorded before the agent sees the answer:
only a confirmed refusal can fall back to a queued delivery. A queued answer
paused by a delegator's stop is reported as `delivery: "held"`.
Declining is delivered too;
dismissing the form tells a running agent only, and never starts a turn.
Stopping the chat withdraws its open questions, and an expired one is logged as
`elicitation_resolved` with `expired: true`. An answer whose delivery was cut off
by a restart is marked uncertain instead of being sent again. An answer to a
question from a delegated turn starts a `delegated` run with the limits of such
work and a budget of its own; it cannot delegate either, and is not counted
against a remote initiator's delegation policy. An answer never
approves a tool, and grants the new turn no extra permissions.

**Transport.** The server listens on `127.0.0.1` on a port of its own, never on
the tailnet addresses. It answers `POST /mcp` with plain JSON (`initialize`,
`ping`, `tools/list`, `tools/call`, batches; no SSE stream and no MCP session
id), and rejects requests carrying an `Origin` header. Each chat has its own
64-hex bearer token, unrelated to device tokens and stable while the bridge
runs; it is how a tool call finds its chat. The `mcpServers` entry is

```jsonc
{ "type": "http", "name": "codeaw", "url": "http://127.0.0.1:<port>/mcp",
  "headers": [{ "name": "Authorization", "value": "Bearer <token>" }] }
```

for agents advertising `mcpCapabilities.http`. Others get a stdio entry that
runs `codeaw-bridge mcp-stdio`, a relay to the same endpoint with the URL and
token in `CODEAW_MCP_URL` / `CODEAW_MCP_TOKEN`. Chats owned by the Codex desktop
app and the Antigravity CLI transport get no tools.

**What the agent is told.** The text is: it runs through codeaw, the user is in
the app (usually on a phone) and away from the computer, what the available tools
are for, then `mcp.instructions` from the config. No one channel reaches every
model, so it is sent three ways:

- as the MCP server's `instructions`, which Claude Code adds to its system prompt;
- to Codex, which ignores those, as `developer_instructions`: the bridge starts
  codex-acp with them in `CODEX_CONFIG`, after the `developer_instructions` of
  the user's own `config.toml` (read when the agent starts, never written). An
  unreadable config is left alone and Codex is then not told;
- to MCP clients other than Claude Code, as a note at the end of the first
  tool's description, cut to keep that description within 1024 characters.

`scripts/mcp-smoke.ts <agentId> --prompt` checks an installed agent end to end.

**Chats begun in the Claude desktop app.** Their Claude Code transcript carries
the app's own instructions, which require the app's `ccd_turn` MCP tools every
turn. When the transcript has a line written by the app (`"entrypoint":
"claude-desktop…"`), `session/load`, `session/resume` and a fork from a message
also get a second entry on the same chat token, named `ccd_turn`, at
`/mcp/ccd_turn`:

| tool | arguments | effect |
|---|---|---|
| `update_plan` | `items: [{content, status}]` (≤ 50; also accepted JSON-encoded), `advance?`, `scope?` (ignored) | a `plan` session update; `advance` completes the step in progress and starts the next pending one |
| `wrap_up` | `recap`, `question?`, `buttons?: string[]` (≤ 4) | `buttons` become a `replies` card; a step still in progress is marked completed |

Its `instructions` tell the model that the app's other tools (`ccd_session`,
`ccd_view`, `ccd_pr`, …) do not exist here and that `#local_…` and
`#terminal/…` links do not open on a phone. These calls count as the bridge's own
tools for permissions. `scripts/live-agents-smoke.ts` checks this against a real
desktop transcript.

One writer at a time: Claude Code lists running sessions in
`<CLAUDE_CONFIG_DIR>/sessions/<pid>.json`. While an entry for the chat's session id
has `entrypoint: "claude-desktop…"` and its process runs, the bridge treats the
desktop app as holding the chat. Its housekeeping sweep (every minute) then sends
`session/close` for the bridge's own copy of that chat when nothing is in flight
(no turn, permission request, queued prompt or background workflow). Attaching to
such a chat does not open it in the agent. `session/prompt` fails with
`invalidRequest` while the entry's `status` is `busy` (the app is mid-turn).

**Turns taken in another app.** When no agent process of the bridge's holds a
Claude or Codex chat, the agent's own transcript can move on without it: a turn in
the Claude desktop app, or in a terminal. Every 3 seconds, for each chat a client
has attached, the bridge reads the transcript's newest conversation line. When
that line is newer than the bridge's last contact with the chat, it rebuilds the
chat's log from the agent's history (a new `epoch`). It then sends each attached
client a `full` replay followed by `complete`, and closes its agent process for
the chat again. It waits for the other app's turn to end: an answer with a final
stop reason (Claude Code's `end_turn`, `stop_sequence`, `max_tokens`, `refusal`;
Codex's `task_complete`, `turn_aborted`), an interrupted request, or two minutes
without a line. It also waits while a Claude desktop process for the chat is
`busy`. Loading a transcript that ends in an unanswered message makes Claude Code
answer it in that transcript, which would write into the other app's turn.
`session/prompt` on such a chat first takes in those turns the same way. The
bridge reopens chats without the agent's replay, so a send would otherwise leave
them out of the log for good. While the other app's turn is still running,
`session/prompt` fails with `invalidRequest`. So does `_codeaw/session/reimport`,
and so do `session/load` and `session/resume` for a chat the bridge has not opened
before. For a chat it already has, they return what it has, and the rest follows
once that turn ends. A re-read keeps the model, mode and other options chosen for
the chat in codeaw.

Lines that the bridge's own process writes unasked are not another app's: Claude
Code reports a background command that ended, or that was lost with its previous
process, and Codex goes on with a goal. Nor does the bridge wait for a turn that
went down with its own process. It knows such a turn by the `entrypoint` of its
last line when Claude Code's registry (`~/.claude/sessions`) lists no running
process of that kind for the chat, and otherwise by the run it has recorded as
`interrupted`.

**Handing a chat back.** The Claude desktop app keeps one Claude Code process for
each chat it has open, and that process reads the transcript only when it starts.
A message typed in the app after a turn the bridge ran would continue from before
that turn and leave it out of the conversation. So when a bridge turn ends in a
chat the desktop app holds, and the transcript's newest conversation line was not
written by the app and is newer than the app's process (`startedAt` in its registry
entry), the bridge ends that process while its `status` is `idle`, with exit code
0, and removes its registry entry. The app takes a clean exit quietly and starts a
new process from the transcript on the next message there. The process is left
alone while it has a shell child (a dev server, a watcher) or a subagent of its own
that has not finished (`<session id>/subagents/agent-*.meta.json` without
`finished: true`, its transcript written in the last ten minutes); the sweep tries
again every minute. Windows only: the process is told from a later one with the
same id by its creation time (`procStart`), and elsewhere no signal is known to
leave the app quiet.

Claude Code repeats a finished subagent's last state after every history load.
The bridge leaves out a subagent card update that changes nothing. A client
showing only the newest page would otherwise draw that long-finished card again
under the latest message.

**Claude subagents.** With `clientCapabilities.subagents`, claude-agent-acp reports
each subagent as a child session. The bridge files the child's work under its
card, `subagent:<child>`. Claude Code marks that work with the parent's launch
call (`_meta.claudeCode.parentToolUseId`), which clients are not shown. Only a
call the child made itself becomes the owner `subagent:<child>:<call>`. Logs that
bridges before 2026-11-23 stored filed child work under
`subagent:<child>:<launch call>`; the app places that work on the `subagent:<child>`
card.

**Permissions.** For the presentation tools, `get_cpa_quota` (read-only) and
the `ccd_turn` tools, the bridge
answers an agent's `session/request_permission` itself (`allow_once`,
else `allow_always`) and clients never see the request. A call counts as one of
them when the agent names the tool (`_meta.claudeCode.toolName`, or
`rawInput: {server: "codeaw", tool}` as codex-acp reports it), or its title is
`mcp__codeaw__<tool>` (or `mcp__ccd_turn__update_plan` / `wrap_up`) on a call
that is not a shell command. Conversation tools do not get this exemption:
provider requests follow normal permission policy. The bridge separately
checks new folders, settings and delegation grants as described above.

Config: `mcp.enabled: false` turns the server off; `agents.<id>.mcp: false`
keeps it from one agent; `mcp.instructions` (at most 4000 characters) adds text.

## Companion

The bridge can run an agent of its own, `companion` (transport `companion`), when the
config has a `companion` section that is `enabled`. It is not written to `agents`; the
bridge adds it to the agent list at startup and when `_codeaw/companion/configure`
enables it. It answers ACP like any agent: `session/new`, `session/resume` (required,
so chats reopen after a restart or idle stop), `session/set_config_option`
(`model` from the gateway's `/v1/models`, `effort`, boolean `fast`), `session/set_mode`
(`full`, `ask`), `session/close`, `session/prompt` and `session/cancel`. Ordinary chat calls
`POST <baseUrl>/responses` (default `protocol: responses`, streamed, `store: false`)
or `POST <baseUrl>/chat/completions` (`protocol: chat`, no provider web search).
Both use the same tool, usage and budget checks. No automatic protocol fallback. New chats default to `ask`. Saved modes survive upgrades. In `ask`, shell,
file changes, external MCP tools (including those with `readOnlyHint`) and privileged
Codeaw MCP tools require `session/request_permission`. Generic auto-accept and
delegated approval never answer companion requests. Background shell starts,
`move_file`, bridge `show_files`, `schedule_cancel` and `fetch_url` require `allow_once` even in `full`. Requests expire
after two minutes. URL fetch rejects redirects and limits responses to 8 MiB.
Successful fetch results include source metadata in `rawOutput.source` (URL minus
query/fragment, `fetchedAt`, HTTP `status`, and SHA-256 of the downloaded bytes).
Original tool inputs may still contain full URLs. Shell jobs belong to their
originating chat and include their initiating Run ID in status reports. Both foreground and background jobs
have a default 120-second timeout, capped at 1800 seconds. Timeout requests a process
tree stop. Native file tools check resolved paths against chat and workspace roots,
protect bridge state and allow read-only access to device uploads. Shell and external
processes retain their OS privileges.

Its chats get the codeaw MCP server with the conversation tools and `ask_user`, whatever
`mcp.conversations` says; companion chats are never targets of conversation tools.
It also connects to the MCP servers of Claude Code (`~/.claude.json`, user level and the
project matching the chat's cwd) only with `importClaudeMcp: true`, and to
`companion.mcpServers`, minus `disabledMcpServers`. Images in tool results go to the
model and are stored in the log as `codeaw-blob:` references (for every agent).

`initialize._meta.codeaw.companion` is `{supported: true, enabled, configured, agentId,
name, petId?, homeSessionId?}`. The home chat is the companion's own projectless chat;
scheduled wake-ups run there unless the schedule names another companion chat.

**Standalone images.** With `supportsImageTool: true` the paired device can
choose **＋ → 直接生圖** in an empty companion composer, or send
`/image <description>` or `/畫圖 <description>` to request one potentially billable
image directly. The shortcut fills the command; only sending it starts the request.
Attach up to four **photos** (ACP `image`, not file links) in that same message for an edit. Only the description and those photos
go to the saved Images API; this command skips the chat model, tools from MCP,
memory extraction and subsequent chat context. It works with text-only chat
models. The normal chat photo path still requires a vision-capable chat model.
A scheduled, delegated, queued or automatically retried turn cannot use these
commands. Re-sending an old `codeaw-blob:` URI does not grant tool access;
attach a fresh image.

For natural-language requests the model can call `image_create` with
`{prompt, references?: string[]}`. Each newly attached photo has an opaque
`attachment://<turn>/<index>` handle valid only for that turn. For external
sources see [reference grants](image-sources.md) and the `/image-sources`
command. Natural-language tool calls always require one in-chat `allow_once`
(even in full mode) before source access or a potentially billable POST.
The bridge shows the model, destination host, references and prompt. No
model-supplied credentials, arbitrary paths, output filenames or host overrides.

The optional `companion.imageModel` overrides automatic selection. Otherwise
prefer `gpt-image-2.6` if advertised (preserving provider prefixes), then
another recognized GPT Image model, never a guessed ID. Model discovery is
not an endpoint test. Avatars and animation cards share the same ranked
suggestions and remain subject to their own review and save actions. Den
credentials are not used for images.

One POST per turn, `n=1`: JSON `/images/generations` without photos or multipart
`/images/edits` with selected reference bytes. Static PNG, JPEG or WebP only;
8 MiB per image, 16 MiB total input. No redirects, URL-only results, implicit
text-only fallback, model retries or changes of avatar. Successful outputs
are standard file cards readable by paired devices in the 30-day upload
store; save a copy before expiry. Tool results contain only a text receipt,
not the generated bytes.

**Tool catalog.** Paired clients can inspect tool `id`, `version`, model-facing
`name`, `source` (native, bridge, mcp, provider), `capability`, `effects`, `risk`,
`approval` (none, ask, always, unavailable), `scheduled`, `available` and optional
`reason`/`server`. `ask` follows chat mode; background shell always asks. MCP
entries are a snapshot from the home chat's last foreground discovery in memory
(`discovered`); listing never starts processes or connects to servers. Hosted
search reflects model-family support, not a provider health check. Runtime
presence is a PATH check, not proof of usable isolation. No general Python or
Node sandbox is provided. An attempted unavailable runtime call blocks its batch;
the separate, privileged `shell` tool is not a substitute for isolation.

**Companion artwork skills.** Normal interactive turns on either model protocol
also expose the following typed native tools. The paired app can show the built-in catalog
from `get.skills` (an array of `{id, title, description}`). No skill files, paths,
URLs, installers, executable code, external tools or extra permissions are loaded.

| Model tool | Arguments | Result |
| --- | --- | --- |
| `skill_list` | `{}` | Summaries for `portrait-design`, `sprite-loop` and `loop-review` |
| `skill_read` | `{id}` | One recipe's steps as reference-only tool data; never a system instruction |
| `companion_state` | `{}` | Avatar kind, generation setup, supported actions and current loop timing if set; no paths, images, credentials or prompts |
| `animation_timing` | `{durationMs: 640..2400}` | Nearest supported eight-frame loop duration, frame interval and eight start times in ms |
| `drawing_draft` | `{prompt}` | Suggest an editable static avatar description |
| `animation_draft` | `{prompt, action, target?}` | Suggest an editable working, spin or custom loop and choose the destination track |
| `animation_state` | `{mode}` | Choose a temporary pose for this turn, or `auto` to stop overriding. No artwork is generated or saved. |
| `animation_play` | `{actions: [...]}` | Send a temporary sequence of 1–4 actions to the open chat. Never generates or saves artwork. |

Track names: `idle`, `working`, `running`, `runningLeft`, `waving`, `jumping`,
`failed`, `waiting`, `responding` and `review`. Omitted targets default to
`idle` for spins, otherwise `working`. Thinking shares the review track;
gaze cells are reserved. Playback adds the poses below, `look` and a local `spin`
effect. A successful play emits a live-only `_codeaw/companion/play`
notification with `{sessionId, actions}` to attached subscribers. It is not a
history entry or guarantee that a device displayed it. The app respects
reduced motion; the latest cue replaces any active sequence.

The ongoing poses are `thinking`, `working`, `coding`, `reading`, `searching`,
`writing`, `testing`, `review` and `responding`. `animation_state` emits
`_codeaw/companion/pose` with `{sessionId, runId, mode}` only to foreground
subscribers viewing this live interactive turn. It returns `sent_to_chat` or
`no_viewer`, not a display guarantee. A new pose replaces the previous one.
A one-shot sequence interrupts but does not extend it. The app drops the
override after 60 seconds, on `auto`, on turn change/end, at a permission
wait or error, or when the view goes inactive. There is no notification replay.
Like any tool call, the invocation itself may still appear in the transcript.
The client uses existing tracks and local animated accents (including for
static avatars), never changing the atlas, permissions or activity indicator.

Drafts are text suggestions, **not** generation, approval, or image storage.
Only interactive turns can suggest them, even in `full` mode. Strict schemas
reject extra arguments such as approval flags, credentials and attachments. Draft
prompts are limited to 1,500 characters. The paired app reads `get.artDrafts`:
up to four newest `{id, kind: "portrait"|"animation", prompt, action?, target?}` entries
across the bridge. The in-memory list expires entries after 30 minutes and
doesn't survive bridge restart. As with other tools, the originating chat can
still contain the tool call in its history. Draft IDs grant no authority; the
user can edit the text and separately confirm the exact provider and request.

The bridge emits a `companion_art` card containing `draftId`, `animated`,
`target?` and `expiresAt` (Unix milliseconds) only. The app resolves the live
draft in its originating chat via `art/review`; replay does not generate artwork.
For a card-initiated request, include `artReview: {draftId, sessionId, expectedPetId,
expectedProvider}` in the generation parameters and the subsequent configure
settings. Use null for an absent pet. The bridge validates the live draft,
provider and avatar immediately before dispatch, removes this context from
the image request, and consumes the draft only upon a successful avatar save.
The app packs eight generated poses into the chosen track, sampling to its
native length for shorter tracks. Existing v3 work timing and gaze are
preserved; replacing idle disables the optional work-on-idle override.

**Native files.** `copy_file` (up to 64 MiB) and `move_file` (same filesystem
with hard-link support) take `source` and `destination` and never overwrite.
`data_script` v1 takes these plus `columns` and ordered `steps` (`filter` on
`field` and `equals`, `sort` on `field` with optional `descending`, `count_by`
on `field` producing that key and `count`, or `limit` to `rows`). It interprets
only these operations: UTF-8 JSON array of up to 5,000 flat rows / 1 MiB, 12 steps,
32 output columns, new CSV, Markdown table or JSON up to 2 MiB. No general code,
network, or subprocess. Source and destination metadata, including all files in
`show_files`, are checked again before dispatch. Cards share local files with
paired devices; they are not immutable copies. New receipts identify the tool by
namespaced ID in `capability`; older unqualified receipts remain readable.

**Schedule review.** `schedule_create` can only create disabled drafts. A paired
client reviews the entire prompt, timing, target and silent flag. Send the current
`reviewId` to `schedules/approve` to enable a draft. The bridge consumes that ID and
sets `approvedAt`. Editing a companion-created schedule invalidates approval and
rotates the review ID. Legacy companion schedules require review on upgrade.
Pending drafts reject both enable and manual run. Every wake-up, including manual
runs, gets at most eight model steps and only `now`, `memory_read`, `memory_search`
and `schedule_list`. The bridge skips MCP startup and hosted search. A disallowed
tool call stops the wake-up with a visible warning even during a silent check-in.

**Wake-ups.** Schedules live in `<dataDir>/companion/schedules.json` and run in the
bridge, not in the agent. When one fires, the bridge starts a turn without any client:
the logged user message is `⏰ <label>` with `_meta.codeaw.wakeup = {scheduleId, label,
silentAllowed}`; the agent gets the schedule's prompt in `session/prompt._meta.codeaw.wakeup`.
A busy chat queues reminders and skips check-ins (`silentAllowed`). A check-in that finds
nothing to say returns `_meta.codeaw.silent: true`: the agent sends none of that turn's
updates, the bridge appends `{type: "wakeup_silent", promptId}` and sends no turn-end push;
clients hide that wake-up message. Missed runs less than 12 hours late (30 minutes for
check-ins) run once when the bridge starts. A persisted `pending` dispatch has an
unknown outcome after restart. The scheduler records it as `missed` and skips replay.

Scheduled inference uses a temporary transcript and separate cache key. Only the
wake-up request and its own tool exchanges enter that transcript. It never loads
or rewrites the target chat's model history, summary or usage calibration. The
profile and session-scoped facts are excluded. Normal delivery and cancellation
still use the target session; scheduled turns never trigger memory extraction.

**Context.** Stable instructions precede the per-turn snapshot (including up to
12 relevant memory descriptions, six for schedules, and upcoming events). Workers
do not inherit the companion memory store in their prompts. This is not OS isolation.
`companion.contextWindowTokens` (YAML only, 16384–1000000, default 65536;
schedules capped at 32768) budgets instructions, schemas, messages, images and
output. The bridge estimates UTF-8 size even without usage and uses observed input
usage only to tighten the estimate. It refits whole turns before each model call,
keeping tool calls with results and rejecting an oversized current turn. On
windows below 32768, if the current turn alone would not fit, the bridge may
lower the output cap to as little as 1024 tokens. This never expands the total
budget or admits extra history. Only an explicit `utilityModel` can summarize
older turns against the foreground Run budget.
If unavailable or unsuccessful, old turns stay on disk but are omitted as needed.

**Memory.** `<dataDir>/companion/memory/` holds one Markdown file per fact (YAML front
matter: name, description, type `user|feedback|project|reference|event`, `when` for
dated events) and `profile.md`. Existing `journal/` entries are searchable.
Facts have a stable `memoryId`, a monotonic `revision`, `origin`, and `scope`:
`local_private` (default, shared across this bridge's companion chats and timers)
or `session` (model recall limited to the originating `sessionId`). Paired devices
can manage both. Names are unique across scopes; editing preserves the scope.
The local `.history/<name>.json` sidecar keeps the latest 20 revisions including
bodies, also for `profile`. First observation of legacy Markdown does not rewrite
it. Later external edits are recorded on read. History moves to trash with the
file and expires with it; restoring retains its ID, reusing a name starts a new ID.

Model tools propose changes in `proposals.json` (up to 32 outstanding). Each has
`id`, `source` (public session ID), `origin` (`tool` or `extraction`), `created`,
`baseRevision` (SHA-256 of the file or null), and a payload of `{op:"write",input}`,
`{op:"delete",name}` or `{op:"profile",text}`. Only a configured `utilityModel`
enables after-turn extraction, which may only propose writes. It receives a bounded
exchange and selected index without tools or retries. `companion.dailyMemoryCalls`
(YAML only, 0–10000, default 20, zero disables extraction) is independent of Run
budgets. `<dataDir>/companion/memory-usage.json` charges attempts before dispatch
by bridge-local day. `usage` reports `{day, calls, limit, tokens, reports}`; tokens
only count reported totals. A damaged ledger blocks extraction, not manual review. Approval checks the
current revision and fails on conflict. Rejecting a suggestion removes it. Paired
clients may still edit directly. Deletion moves a fact to `.trash/`, excluded from
retrieval, with 30-day recovery. Listing or restoring deleted entries prunes expired
files. Restoration by opaque ID never replaces an existing fact.

| method | params | result |
|---|---|---|
| `_codeaw/companion/tools/list` | – | `{tools, discovered}` (see Tool catalog) |
| `_codeaw/companion/get` | – | settings without the key (`configured` says whether one is set), `mcpServers`, `pets` |
| `_codeaw/companion/configure` | `{settings}` (any of `enabled`, `paused`, `protocol`, `baseUrl`, `apiKey`, `model`, `effort`, `fast`, `utilityModel`, `mode`, `persona`, `briefing`, `checkins`, `quietHours` (null clears), `importClaudeMcp`, `disabledMcpServers`) | like `get`; written to `config.yaml` keeping comments |
| `_codeaw/companion/home` | – | `{sessionId}` of the home chat, created on first use |
| `_codeaw/companion/art/review` | `{sessionId, draftId}` | Companion info scoped to this one live draft, or `{}` for a stale or unrelated reference |
| `_codeaw/companion/pets` | – | `{pets: [{id, displayName, description, mimeType, size}]}` from `$CODEX_HOME/pets` |
| `_codeaw/companion/portrait/generate` | `{id, model, prompt, expectedBaseUrl}` | `{image}` (base64 preview only); explicitly requested, potentially billable |
| `_codeaw/companion/animation/generate` | `{id, model, prompt, action, expectedBaseUrl, expectedProvider, approved: true}` | `{image, columns: 4, rows: 2, action}`; one potentially billable grid, not a save |
| `_codeaw/companion/portrait/cancel` | `{id}` | `{cancelled}`; only cancels the matching portrait or animation job on this connection |
| `_codeaw/companion/memory/list` | – | `{profile, hasProfileHistory, memories, proposals, deleted: [{id, name, deletedAt}], usage?}` |
| `_codeaw/companion/memory/history` | `{name}` (including `profile`) | `{memoryId, revisions: [{revision, at, hash, origin, body, description?, type?, when?, sessionId?, source?, runId?, proposalId?}]}` oldest first |
| `_codeaw/companion/memory/review` | `{id, accept: boolean}` | `{}` |
| `_codeaw/companion/memory/restore` | `{id}` | `{}` |
| `_codeaw/companion/memory/read` / `write` / `delete` | `{name}` / `{name, description, type, body, when?}` / `{name}` | entry and body / `{entry}` / `{deleted}` |
| `_codeaw/companion/profile/set` | `{text}` | `{}` |
| `_codeaw/companion/profile/export` | – | v1 persona, default models, protocol, effort, fast and context/extraction limits. No endpoint, keys, MCP, memory, permissions or task grants. |
| `_codeaw/companion/tasks/list` | – | `{paused, tasks, memories, workers}`; worker candidates include sessionId and fingerprint |
| `_codeaw/companion/tasks/create` | `{task}` | `{id}`; same UUID and template are idempotent |
| `_codeaw/companion/tasks/state` | `{id, state}` | `{}`; active, paused, or archived (terminal) |
| `_codeaw/companion/tasks/run` | `{id, requestId}` | attempt; retries use the same UUID while in history |
| `_codeaw/companion/schedules/list` | – | `{schedules}` |
| `_codeaw/companion/schedules/upsert` | `{schedule: {id?, label, prompt, kind: once\|daily\|weekly\|interval\|cron, at?, inMinutes?, time?, days?, everyMinutes?, from?, to?, cron?, silentAllowed?, sessionId?}}` | `{schedule}`; built-in briefing and check-ins change through `configure` |
| `_codeaw/companion/schedules/approve` | `{id, reviewId}` | `{schedule}` |
| `_codeaw/companion/schedules/enable` / `delete` / `run` | `{id, enabled}` / `{id}` / `{id}` | `{schedule}` / `{deleted}` / `{outcome, sessionId}` |
| `_codeaw/companion/activity` | `{limit?}` | `{activity: [{at, scheduleId, label, status, sessionId?, promptId?, note?}]}`, newest first |

`GET /api/companion/pet/<id>/sprite` (device auth) returns the pet's spritesheet: 8
columns of 192×208 cells, rows in Codex's order (idle, run right, run left, wave, jump,
failed, waiting, running, review).

When `get` advertises `supportsPortraits: true`, `configure` also accepts
`settings.portrait: {width, height, rgba}` (1–512 pixels per edge, canonical
base64 of unpremultiplied RGBA8 rows). The bridge encodes a private PNG in
`<dataDir>/companion/portraits/` and stores only its content-derived ID in
`persona.petId`. The same authenticated sprite URL serves this single static
image, not an animation grid. Saving another pet or setting `persona.petId`
to null removes the previous portrait. No original file or metadata is uploaded.

When `get` advertises `supportsAnimations: true`, `configure` accepts
`settings.animation: {approved: true, version, width, height, rgba, frameMs?, playOnIdle?}`
**instead of** `settings.portrait`. The user must preview and explicitly save
the edited or imported sheet. `rgba` is canonical base64 of unpremultiplied
RGBA8 rows, not the original image file. All supported layouts are 8 columns
of 192×208 cells; widths and heights are exact and do not overlap.

| Version | Size | Required frames per row |
| --- | --- | --- |
| 1 | 1536×1872 | 6, 8, 8, 4, 5, 8, 6, 6, 6 (original nine rows) |
| 2 | 1536×2288 | v1 + two rows of 8 gaze directions, clockwise from up |
| 3 | 1536×2496 | v2 + one 8-frame working/action loop |

Only v3 accepts `frameMs` (integer 80–300, default 125). Its value is returned
as top-level `animationFrameMs` until the avatar changes. Only v3 can opt in
to playing the same action loop while idle with `playOnIdle: true`. The bridge
then returns top-level `animationPlayOnIdle: true`. Omitting this flag on a
new sheet uses the normal idle track; the idle and gaze artwork is retained.
Each required cel must have a nontransparent pixel. The bridge clears hidden
RGB and unused cels, packs a private PNG in the portrait directory and sets `persona.petId` to
`codeaw-animation-<SHA256 of PNG>`. Only the active upload is served through
the authenticated sprite URL. The previous upload is kept if validation fails
and removed on replacement/reset. Before replacing or resetting a saved
animation, offer export and confirm removal. Include its exact currently
displayed ID as top-level `settings.replaceAnimationId` in that same save.
A missing or stale confirmation cannot remove a newer animation. Older readers
can continue playing the original rows and editing unrelated settings. Older
bridges lack `supportsAnimations` so clients must not submit an animation to them.

Generation is a separate paired-device operation, not a tool or chat turn.
The bridge checks that the saved, enabled, non-Den provider with a key still
matches `expectedBaseUrl`, then makes one non-redirecting request to
`POST <apiBase>/images/generations` with `{model, prompt, n: 1}` over HTTPS
or loopback HTTP. The bridge normalizes a single inline result to canonical
base64. Supported forms are `data[0].b64_json`, `data[0].url` containing an
inline image data URI, `output[].type = image_generation_call` with a
completed `result`, an Images API `image_generation.completed` event, or a
PNG/JPEG/WebP response with the corresponding image content type. It does
not follow external image URLs or use partial frames. A portrait is limited
to 8 MiB decoded (12 MiB envelope); a frame grid to 16 MiB (24 MiB envelope).
One job per connection, 300-second deadline, no automatic retries. Failures
report bounded codes such as `[IMAGE_TIMEOUT]`, `[IMAGE_HTTP_429]` and
`[IMAGE_URL]`, never upstream bodies, prompts or credentials.
Cancellation or disconnect cannot guarantee that the provider stopped billing.
Preview does not change settings: the client must explicitly submit a
normalized frame or sheet through `configure` to use it.

For `animation/generate`, confirm each new request in the app. `expectedProvider`
must also match the saved `custom` or `cpa` provider; paused companions cannot
start an animation job. Use a fresh 1–80 character alphanumeric, underscore or
hyphen `id` for each confirmation. A connection accepts up to 128 unique animation
submissions and refuses to repeat an ID, including after cancellation. An
`action` of `working`, `spin` or `custom` selects the motion brief. The bridge
adds fixed instructions for eight coherent poses in a 4×2 grid to the reviewed
text, never an existing avatar, photo, chat attachment, memory or draft ID.
The provider must return one inline image, not eight separate images. The app
must decode a static sheet, validate its dimensions and inspect the eight cells
before packing or saving it. Alignment and character consistency depend on
the image model: preview the loop and reject bad results before saving.
The app rounds shared cell boundaries for odd width or height, validates all
eight frames, and samples the loop evenly for shorter target rows. It replaces
only the selected motion, preserving other tracks and any gaze rows. A failed
source atlas load can be retried from the same in-memory grid without calling
the image endpoint again.
Existing static portrait generation remains compatible with older clients.

### Local tasks

A paired client authorizes an immutable `{id: UUID, label, prompt, trigger, delivery: "notify"|"silent", memory?, worker?}`.
Trigger shapes: `{kind:"manual"}`, `{kind:"daily", time:"HH:MM"}` (host clock), `{kind:"interval", everyMinutes:5..10080}`,
or `{kind:"after", taskId}` for a previously registered task. Success emits a local completion event; no transcript or output becomes another prompt.
Dependencies are live only, not replayed after restart. Busy targets are not queued. Missed ticks coalesce. A selected local-private memory's ID and revision are compared
against the baseline at creation or last success; unchanged checks skip inference. A missing memory fails closed.

`worker: {sessionId, fingerprint}` requires `runtime.allowBackgroundDelegation`, an eligible existing ACP chat, and unchanged settings at dispatch.
External agents keep their own history and permissions. No bridge auto-approval, steering, or further delegation during a task. Without a worker, the isolated scheduled companion path applies.
Runs carry `taskId`, `occurrenceId` and optional `originRunId`. Results stay in the target chat; silent delivery (including quiet hours) suppresses successful completion pushes, not errors or approvals.
The local `companion/tasks.json` store retains the last 50 checks per task. In-flight claims on restart become interrupted, never automatically retried.
Setting `paused: true` blocks new companion turns, tasks and schedules without cancelling in-flight work or pausing unrelated agent chats.

## Memory

Memories and past conversations of all agents (see [memory.md](memory.md)). A bridge
that has them sets `initialize._meta.codeaw.memory: true`. Every method is a request
`_codeaw/memory/<method>` from a paired device, which acts as the user. Methods marked
† are refused for a device that was vouched for by another bridge.

| method | params | result |
|---|---|---|
| `status` | | `{enabled, canManage, counts, index, sources, bridges, projects, agents, policy, settings, backups}` |
| `search` | `query`, `kind?`, `agent?`, `project?`, `session?`, `bridge?`, `source?`, `since?`, `until?`, `limit?`, `cursor?` | `{results: Hit[], nextCursor?, bridges?: [{bridgeId, bridge, status}]}`; a `status` other than `ok` says why a bridge is missing |
| `read` | `id`, `view?: "content" \| "history"`, `before?`, `after?`, `maxTokens?` | one memory, or a page of a conversation. Agents get the earlier versions they could have read, other bridges none |
| `list` | `view: "shared" \| "native" \| "archived" \| "deleted" \| "conversations"`, filters, `offset?`, `limit?` | `{items, total, next?}` |
| `write` | `id?` with `expectedRevision`, `title`, `body`, `scope`, `type`, `tags`, … | `{memory}` |
| `status_change`, `revert`, `merge` | `{id, status}`, `{id, revision}`, `{keep, drop}` | `{memory}` |
| `proposals`, `review`, `duplicates`, `access`, `handoff` | | what agents suggest, and the answer to it; similar pairs; who read what; the state of a conversation |
| `policy`†, `settings`†, `share`†, `sync`†, `rebuild`†, `purge`†, `export`†, `import`†, `backup`†, `restore`† | | |
| `refresh` | | looks for changes in the background |

Ids are `mem_…` (shared), `nat:<source>:…` (an agent's own, read-only), `conv:<sessionId>[#seq]`
and `hand_…`, prefixed with `<bridgeId>/` when they are on another bridge. Failed writes
carry `error.data`: `{memory: "conflict", current}` or `{memory: "duplicate", existing}`.

A client that sends `memory: true` in `_codeaw/client/state` gets
`_codeaw/memory/changed {what: "memories" | "proposals" | "index" | "policy"}`.

`session/prompt` accepts `_meta.codeaw.memoryRefs` (at most 10 ids): their text goes to the
agent with this one message. What the bridge adds stands in a separate text block
`<codeaw-memory>…</codeaw-memory>` after the user's own blocks and is never part of the log.
A turn that used memories ends with a `memory_use` card:

```jsonc
{ "kind": "memory_use", "turnPromptId": "…", "items": [
  { "ref": "conv:claude:…", "title": "…", "agent": "Claude Code", "kind": "conversation",
    "how": "recall" | "picked" | "search" | "read" | "handoff", "bridge": "office-pc", "sessionId": "claude:…" } ] }
```

Agents use the MCP tools `memory_search`, `memory_read`, `memory_write`, `memory_handoff` and
`memory_sources`; the external MCP server has them too, acting as its paired device.

Linked bridges use the peer operation `memory` (`{version: 1, depth: 1, requestId, source, call}`)
only after the other side has advertised the capability `memory`, which it does while it has a
grant for the asking bridge. A bridge answers from its own data and never passes a request on.

## Extension methods (client → bridge requests)

| method | params | result |
|---|---|---|
| `_codeaw/agents/list` | – | `{agents: AgentInfo[]}` |
| `_codeaw/agents/authenticate` | `{agentId, methodId}` | `{agent: AgentInfo}` |
| `_codeaw/agents/restart` | `{agentId}` | `{}` |
| `_codeaw/workspaces/list` | – | `{allowAllPaths, roots: [{path, name, source: "config"\|"session"\|"filesystem"}]}` |
| `_codeaw/fs/list` | `{path}` | `{path, parent?, entries: [{name, path, type: "file"\|"dir"\|"link", size, mtime}]}` |
| `_codeaw/fs/mkdir` | `{path, name}` | `{path, name}` (created child directory) |
| `_codeaw/fs/read` | `{path, maxBytes?}` | `{path, size, mtime, binary, truncated, text?, mimeType?}` |
| `_codeaw/fs/search` | `{cwd, query?, limit?}` | `{cwd, files: [{path, relative, type: "file"\|"dir"}], truncated}` — best matches first; `relative` uses `/` |
| `_codeaw/git/status` | `{cwd}` | `{root?, branch?, files: [{path, index, worktree, origPath?}]}` |
| `_codeaw/git/diff` | `{cwd, path?, staged?}` | `{diff, truncated}` |
| `_codeaw/terminal/list` | `{}` | `{terminals: [{terminalId, creationId?, cwd, shell, backend?, exited, exitCode?}], activeTerminalId?, maxTerminals, tmuxAvailable?}` |
| `_codeaw/terminal/open` | `{cwd?, terminalId?, createNew?, creationId?, afterSeq?, cols?, rows?}` | `{terminalId, cwd, shell, backend?, exited, exitCode?, lastSeq, full, events}` |
| `_codeaw/terminal/write` | `{terminalId, data}` | `{}` |
| `_codeaw/terminal/resize` | `{terminalId, cols, rows}` | `{}` |
| `_codeaw/terminal/detach` | `{terminalId}` | `{}` |
| `_codeaw/terminal/close` | `{terminalId}` | `{}` |
| `_codeaw/session/reimport` | `{sessionId}` | `{epoch}` (attached clients get a `full` replay, then `complete`) |
| `_codeaw/session/remove_prompt` | `{sessionId, promptId}` | `{removed, reason?: "processing"}` |
| `_codeaw/session/release_prompt` | `{sessionId, promptId}` | `{released}`: releases a held message. `{released: false, reason: "blocked"}` leaves it held when an earlier queued prompt must go first. |
| `_codeaw/session/fork` | `{sessionId, messageId, prompt, clientPromptId, replace?}` or `{sessionId, messageId, dryRun: true}` | new chat setup + `replaced?`, or `{ok, newSession}` (see editing a sent message) |
| `_codeaw/session/auto_accept` | `{sessionId, mode: AutoAcceptMode \| null}` | `{sessionId, mode, effective}` (`null` clears per-chat override) |
| `_codeaw/auto_accept/get` | `{}` | `{default: AutoAcceptMode, agents: Record<string, AutoAcceptMode>}` |
| `_codeaw/auto_accept/set` | `{default?: AutoAcceptMode, agentId?: string, mode?: AutoAcceptMode \| null}` | `{default, agents}`; broadcasts `_codeaw/auto_accept` to all clients |
| `_codeaw/history/tool` | `{sessionId, epoch, toolCallId}` | `{epoch, seq, t, update}` (see deferred tool history) |
| `_codeaw/history/page` | `{sessionId, epoch, before, pageBytes?}` | `{}` after the `_codeaw/history/page` notification (see paged history) |
| `_codeaw/notify/info` | – | `{enabled, server?, topic?}` |
| `_codeaw/notify/test` | – | `{sent}` |
| `_codeaw/cpa/status` | `{}` | `{supported: true, configured, endpoint?}` (the key is never returned) |
| `_codeaw/cpa/configure` | `{endpoint, managementKey?, keepExisting?}` | `{supported: true, configured: true, endpoint}` |
| `_codeaw/cpa/forget` | `{}` | `{supported: true, configured: false}` |
| `_codeaw/cpa/accounts` | `{endpoint?, managementKey?}` | `{accounts: CpaAccount[], checkedAt}`; omitted credentials use bridge settings |
| `_codeaw/cpa/quota` | `{accountId, endpoint?, managementKey?}` | `CpaQuota`; omitted credentials use bridge settings |

File-system methods and project-based `session/new` only accept paths inside the configured
workspaces or a known session `cwd`, unless the PC administrator opts into
`filesystem.allowAllPaths: true`. The opt-in adds existing Windows drive roots
(or `/` on POSIX) and allows all absolute paths accessible to the bridge account.
There is no remote API for enabling it. This exposes private files to every
paired device; it is not a sandbox for agents or interactive shells. Paths are
resolved through links before containment checks, and new sessions require an
existing directory.

`fs/search` ranks git's tracked and unignored files (and their folders) when
`cwd` is in a repository; elsewhere it walks the folder, skipping dependency
and build folders, within size and time limits. File lists are cached for ten
seconds.

`fs/mkdir` resolves and checks the existing parent `path` before creating a
single child. `name` must be a valid single directory component (maximum 200
characters); traversal, separators, control characters and reserved Windows
names are rejected. It never creates missing ancestors or overwrites an
existing file/directory. The result is the canonical created directory path.

### CPA usage

The bridge calls CLIProxyAPI's management API with a Bearer Management Key,
not a model API key. `endpoint` accepts an HTTP(S) root/prefix, management page,
or explicit `/v0/management` or `/v8/management` URL. Embedded credentials,
query strings and fragments are rejected; redirects are not followed.
Root URLs default to v0. v0 uses `auth-files` and `api-call`; v8 uses
`credentials` and `requests/api-call`. Requests have a 12-second timeout and
an 8 MiB response limit. Connection failures expose no upstream response body.

`CpaAccount` is `{id, name, provider, label, plan, disabled, unavailable,
status, requests, subscriptionUntil}`. `id` is opaque; `requests` is the CPA
success/failure count if supplied, not an allowance. The bridge discards raw
credentials and only caches minimal query metadata and normalized quotas in
bounded, endpoint/key-isolated memory scopes (evicted after 30 idle minutes). When
configured through `_codeaw/cpa/configure`, the bridge keeps the Management Key in
its private data directory and the app no longer needs to send it on each query.
Neither service-provider tokens nor CPA's potentially secret `account` field are
returned to clients.

`CpaQuota` is `{accountId, windows, resetsRemaining, plan, subscriptionUntil,
checkedAt, status, message?, retryAt?}`, where `status` is `ok`, `stale`, `error`, `unsupported`,
or `disabled`. Each window is `{id, label, remainingPercent, resetAt,
periodSeconds}`. Percentages mean **remaining**, timestamps are ISO 8601 UTC,
and unknown fields are `null`. Windows are classified from provider durations,
not primary/secondary position. `resetsRemaining` is an actual provider reset
credit count; no reset or redemption action is exposed. Queries use fixed
Codex, Claude, Grok and Antigravity usage/plan URLs via CPA's `$TOKEN$`
substitution; they do not send model prompts or download auth files.

Concurrent account-list and per-account quota requests are shared across devices.
Lists and ordinary quota results are cached for 30 seconds; successful Claude
quotas for five minutes, with at least one second between account starts. Claude
profile queries occur at most hourly and only after successful usage queries.
Both management HTTP 429 and embedded provider 429 honor seconds/HTTP-date
`Retry-After`; otherwise retries back off from one minute up to fifteen minutes.
A provider cooldown covers the same provider within that endpoint/key scope,
including manual refreshes; a management API 429 cools down the whole scope.
During cooldown, a previous successful result has `status: stale`,
its original `checkedAt` and a `retryAt`; without a prior result it stays `error`
with no percentages. Stale averages are marked `*`, with times in account details.

The bridge-owned configuration is preferred; older clients fall back to persisting
the endpoint/key in device secure storage. Network access occurs from the PC, so
localhost refers to the bridge machine. Protect remote management connections with
HTTPS or a trusted private network. A past reset timestamp does not prove
replenishment: clients keep the received percentage until refreshed.

The bridge polls its saved CPA configuration every 30 seconds, including when no
client is connected. If a session ends with a recognizable provider quota error,
the bridge records that session and, for eligible runs, sends a `繼續` prompt after the provider's
reported main windows recover and any wait the error itself stated has passed. The
logged prompt carries `_meta.codeaw.autoContinue: true`. A deliberate user prompt replaces the pending
automatic continuation. The app still shares one CPA controller between chat and
usage screens; its foreground polling remains as a display refresh and skips
overlapping automatic requests. Each provider/window is averaged independently,
with one vote per account and one decimal display. Marked stale values retain
their previous weight while rate-limited. Unknown, invalid, failed,
disabled and unavailable values are excluded; zero is valid. Main Codex/Claude
weekly/five-hour windows exclude special allowances. AGY first averages groups
of the same duration within each account. The chat header selects the current
agent's provider; missing windows are hidden, never borrowed from another
provider. Quota colors reflect remaining amount: green >=50, amber
20–49.9, red <20. Account details still show unsupported or unknown quotas.

### File downloads and ZIP exports

`GET /api/fs/raw?path=<absolute-path>&download=1` returns the complete file as an
attachment with its MIME type, byte length and RFC 5987 Unicode filename.
It uses `Cache-Control: no-store` so downloads reflect current PC contents.
Single files have no preview/upload size cap. Authentication and `resolveReadable`
workspace/session/upload-root checks are unchanged.

When `initialize._meta.codeaw.fileArchives` is true, authenticated
`POST /api/fs/archive` accepts JSON `{path: <allowed base directory>,
paths: [<absolute selected files/folders>]}`. The body is limited to 64 KiB,
with 1–500 selections, at most 10,000 archive entries and 2 GiB of file content.
Every selection must be below the base directory and pass the readable path guard.
The full manifest is validated before sending headers; invalid selections return
JSON with HTTP 400/403/404/413 rather than a partial archive.

The response is an `application/zip` attachment, using ZIP STORE to keep its
final `Content-Length` known and avoid compression load during live AI turns.
UTF-8 names, relative directory structure and empty folders are retained;
overlapping selections are deduplicated. Folder traversal skips symlinks and
Windows junctions. Each file is rechecked and opened lazily, one at a time;
backpressure bounds memory. Cancelling the HTTP response closes the active file.
Changes to file sizes or read errors during transfer terminate the response;
clients must reject incomplete downloads, never export their partial files.

Native clients stream into a unique local temporary directory. On completion
they hand the local file to the OS save picker or share sheet and clean it up
afterwards; sharing never includes a PC path or device token. Web clients keep
the response in a browser Blob rather than copying it into Dart byte arrays.
They download via a Blob URL or invoke Web Share from a fresh user gesture.
Browser requests add `inline=1` to either export route to omit the attachment
header while preserving `no-store` and the exact length. This avoids automatic
attachment handling interrupting large XHR Blob transfers; the save click later
supplies the filename through the local Blob URL's `download` attribute.
Progress uses received bytes and `Content-Length`, and cancellation/failure
removes the local partial file or Blob. A 100% progress event alone does not
mean the file is ready; the full HTTP response must complete first.

### File uploads

`POST /api/uploads?sessionId=<qualified-id>&name=<encoded-filename>` accepts raw
bytes with `Content-Type: application/octet-stream` and the same Bearer auth as
ACP. A known session cwd is required. Maximum size is 512 MiB per file; invalid
names, oversized bodies and upload directory links are rejected. Bytes are
saved to a unique filename in `<cwd>/.codeaw-uploads/` without overwriting files.
Success returns HTTP 201 with `{name, path, size, sha256, block}`. `block` is an
ACP `resource_link` with a `file:` URI and local path description; include it in
`session/prompt`. Errors return `{error}` with 400/401/403/413 as appropriate.
Files persist on the PC until explicitly removed.

The bridge writes and hashes bounded chunks directly to disk and removes its
new file if transfer/write fails. Native pickers stream the source file; Web
pickers submit their browser Blob without creating a whole-file Dart byte copy.
The request deadline is one hour, with a two-minute idle timeout on the bridge.

Clients can report bytes handed to the upload transport while the request is
in flight. Reaching 100% is not a storage acknowledgement: only the HTTP 201
response confirms success. Until then, clients keep the upload pending and do
not attach its resource or send a prompt referencing it. Native clients flush
bounded chunks with transport backpressure; Web clients use XMLHttpRequest
upload progress events. Both allow up to one hour for an active transfer.

For compatibility with clients that omit `sessionId`, the same endpoint returns
HTTP 200 `{path, uri, name, size, mimeType?}` and saves under
`<dataDir>/uploads/<id>/<name>`. These files have 30-day retention and are readable
through authenticated `fs/read` and `fs/raw`, but are not offered as workspaces.
Both variants share the 512 MiB cap, streaming writes and transfer deadlines.
Supplying an invalid/unknown `sessionId` is an error and never falls back to the
bridge-scoped route. Storage errors remove partial files and return HTTP 500.

### Interactive terminals

Terminals are separate from ACP agent sessions. `open` starts an interactive
PowerShell on Windows, `$PREFIX/bin/bash -i` on native Termux, or the host's
`$SHELL` (falling back to `/bin/sh`) on other POSIX hosts.
`initialize._meta.codeaw.terminal: false` disables PTYs; absence retains legacy
behavior. Termux advertises `true` only after a local PTY probe. It uses the
same `backend: "pty"` and device-scoped RPCs; there is no Termux-specific
network transport, peer terminal grant, or managed tmux backend.
On Windows, writes normalize LF/CRLF to CR so newline means Enter in PSReadLine;
POSIX bytes are unchanged.
The starting `cwd` must be an allowed workspace directory. The shell itself has
the bridge account's usual permissions; the workspace check is not a sandbox.
`open` with `createNew: true` creates an independent shell, including in a directory
that already has a terminal. Supplying `terminalId` always attaches to that exact
shell. For older clients, omitting both reuses the first shell in the same directory.
New clients supply a stable random `creationId` (1–128 ASCII letters, digits, `_`
or `-`) when creating a tab. Retrying it on the same device returns the same shell
if the original response was lost. `list` includes it to reconcile pending opens.
`list` returns only the authenticated device's terminals in creation order, plus
the last attached terminal ID so a fresh app/browser can restore its tabs and
selection. Listing does not attach viewers or resize shells. There are at most
eight terminals per device, including exited shells until explicitly closed.
Only the authenticated device that created a terminal can list, attach,
write, resize, detach or close it. Dimensions range from 2 to 500; defaults are
80 columns and 24 rows. Input is limited to 64 KiB per request.

Live `_codeaw/terminal/event` notifications contain
`{terminalId, seq, type: "data", data}` or
`{terminalId, seq, type: "exit", exitCode}`. Output is raw terminal text, including
ANSI escape sequences. `open` returns retained events newer than `afterSeq`, plus
`lastSeq`. Notifications can arrive before the open response: buffer them until
the response is applied and discard duplicate sequence numbers. `full: true`
means reset the screen and replay all retained events, because the client is new
or its sequence is outside the retained history.

Leaving the screen detaches without stopping commands. Terminals survive socket
reconnects, page reloads and closed browsers without an idle timeout. They remain
until explicitly closed or the bridge stops. Ordinary `backend: "pty"` shells
do not survive a Bridge restart. With [managed tmux](subbridge-terminals.md)
enabled on Linux, `backend: "tmux"` shells survive a Bridge restart. Existing
methods and device ownership checks apply to both. A restored shell may send a
full snapshot with a new sequence range; a tmux client exit does not report a
shell exit code. Clients must not assume that sequence numbers start at one.
About 512 Ki UTF-16 code units of recent output are
retained in memory, with no terminal output written into the agent event log.
`close` ends the shell and releases its slot; a later `open` starts a new shell.
The Node distribution uses prebuilt node-pty bindings; standalone Bun 1.4.2
releases use Bun's built-in PTY support.

## Extension notifications

| direction | method | params |
|---|---|---|
| bridge → client | `_codeaw/activity` | `{sessionId, agentId, state, pending, queued, title?, updatedAt?, turnPromptId?, turnStartedAt?, completedTurn?, work?, silent?, stopReason?}` — `silent:true` suppresses completion notifications, not state tracking. In a chat that has worked on a Codex goal, `idle` after `end_turn` is sent 3 s later and only if no other turn began, so the pause between two turns is not announced as the end. Sent to **all** connections, attached or not |
| bridge → client | `_codeaw/replay` | see `session/load` |
| bridge → client | `_codeaw/history/page` | see paged history; only to the requesting connection |
| bridge → client | `_codeaw/event` | see event log |
| bridge → client | `_codeaw/terminal/event` | see interactive terminals |
| bridge → client | `_codeaw/bridge/update` | automatic update status; same shape as `initialize._meta.codeaw.bridgeUpdate` |
| bridge → client | `_codeaw/auto_accept` | `{default, agents}` — bridge-wide auto-accept defaults changed; sent to all connections |
| bridge → client | `_codeaw/session/auto_accept` | `{sessionId, mode, effective}` — per-chat auto-accept override changed; sent to attached clients |
| client → bridge | `_codeaw/client/state` | `{foreground: bool, activeSessionId?, notices?: true, inbox?: true}` — the whole state each time: `activeSessionId` is the chat on screen, omitted when none is; `notices` says the client answers `_codeaw/notify` |
| client → bridge | `_codeaw/session/detach` | `{sessionId}` — stop pushing this session's updates/requests to this connection |

## Push notifications

### Live Activity extensions

`work` is `{project, phase, summary, updatedAt}`. `phase` is `thinking`,
`command`, `tool`, `responding`, `attention`, `completed`, `cancelled`, `error`
or `disconnected` (keeps the turn identity while its desktop owner is offline;
it is not treated as completion).
`summary` is a bounded plain-text excerpt (180 Unicode code points) of a command
or a summary/progress message already supplied by the agent. `project` is the
working-directory name. Work changes are coalesced for 500 ms for socket clients.
Turn/completion timestamps are Unix milliseconds and retain their existing
protocol meanings. Old native turns and nested subagent text do not replace
the current parent-turn activity.

Authenticated requests:

| Method | Params | Result |
| --- | --- | --- |
| `_codeaw/activity/list` | `{}` | `{activities: [...]}` current work/turn snapshots without attaching to chat replay |
| `_codeaw/live_activity/info` | `{}` | `{enabled, ready, environment?, includeDetails?, error?}` no key or token |
| `_codeaw/live_activity/register` | `{activityId, sessionId, turnId, pushToken, includeDetails?}` | `{registered, ...info}`; binds to the authenticated device, accepts only its current/completed turn |
| `_codeaw/live_activity/unregister` | `{activityId}` | `{}`; can remove only the requesting device's registration |

The bridge's optional `notifications.liveActivity` configuration holds APNs
team/key/bundle/environment values and a **PC-local** private-key path. It sends
HTTP/2 ActivityKit updates with the app bundle's `.push-type.liveactivity` topic.
Content state fields are `{title?, backgroundUpdates?, project, agent, state, phase, summary, startedAt,
endedAt?, updatedAt}`, with Unix **milliseconds** for its three time fields.
Only APNs `timestamp`, `stale-date` and `dismissal-date` are Unix seconds.
Details require consent in both PC config and phone settings. Push updates are
coalesced for 15 seconds, use 120-second stale dates and 60-second heartbeats;
end events retain the final display for 60 seconds. Registrations survive socket
disconnects but are in memory and must be renewed after bridge restart.
See [iOS Live Activities](live-activities.md) for signing/device prerequisites.
`title` is the chat title (falling back to project). Both are redacted when details
are hidden. `backgroundUpdates` is true on APNs payloads and on local updates only
after that activity's token was registered successfully. The app tracks all running
snapshots and requests multiple activities; ActivityKit controls the device limit.
Registrations are limited to 16 per paired device and 64 across the bridge.

The iOS app may add optional `locationUpdates` to local content state to label
its explicitly enabled background location session. This is independent of
`backgroundUpdates`/APNs registration; no coordinates are added to this protocol.
All active local content uses a stale date 120 seconds after the latest received
bridge snapshot, including when APNs is unavailable. Stale content retains its
system timer and shows “更新已暫停”. Optional native restoration runs after the
app's first screen and cannot block loading saved chats.

### ntfy

When an event needs attention (permission/elicitation request, turn finished,
error) and **no client is connected at all**, the bridge waits
`notifications.ntfy.delaySeconds` and, if still unanswered and still nobody is
connected, publishes to ntfy with `click = codeaw://session/<sessionId>`.
Message text contains only the agent name and the kind of event unless
`includeDetails: true`.

An agent's `notify` call is published at once (see
[Tools for agents](#tools-for-agents)) when no device confirmed showing it,
connected or not, with the same rule for its text; `urgent` raises the priority.

## Subbridge extensions

An `agentTerminal` capability is a separate one-way grant on a
generation-bound delegation link. It is not the `terminal` device feature.
A directly paired admin on the executor grants/revokes it with
`POST /api/subbridges/terminal-access` using `{bridgeId, generation, enabled}`.
The initiating per-chat MCP server exposes `terminal_list`, `terminal_create`,
`terminal_read`, `terminal_write`, `terminal_resize` and `terminal_close`
only when an authorized peer advertises this capability. See the
[agent PTY protocol](subbridge-agent-terminal.md) for qualified IDs,
confirmation requirements, scoped ownership and retry rules.

`bridge.bridgeId` in pairing results and `_meta.codeaw.bridgeId` in ACP
initialization identify the owner. Local session, task and terminal IDs are
only meaningful on that Bridge. Remote conversation tools qualify references
as `<bridgeId>/<localId>`. See [delegation policy and durable admission
receipts](subbridge-mcp.md).

Before sending a saved credential to a network discovery URL, verify the
[device transport](subbridge.md#direct-device-transport). `POST /api/device/tls`
uses a fresh 32-byte hex nonce. `X-Codeaw-Id` is the device ID or `pair`;
`X-Codeaw-Nonce` is that nonce. `X-Codeaw-Proof` is the lowercase hex
HMAC-SHA256 of UTF-8 `codeaw.tls.v1:client:<id>:<nonce>` with the binary
SHA-256 of the UTF-8 bearer (or high-entropy QR bootstrap `k`) as key.
No short pairing code, credential, SSH material or device bearer belongs
in the challenge request. Failed authentication returns 401.

The normal response contains `bridgeId`, `port`, `pin` (lowercase hex SHA-256
of the DER certificate), and `mac` over
`codeaw.tls.v1:server:<id>:<nonce>:<bridgeId>:<port>:<pin>`.
Check both the proof and expected identity before dialing **the same host**
on the returned TLS port, with that exact certificate pin. Behind a trusted
HTTPS proxy or on a trusted same-origin web client, `X-Codeaw-Transport:
origin` requests `bridgeId` and `mac` over
`codeaw.tls.v1:origin:<id>:<nonce>:<bridgeId>` instead. Never accept this
latter proof to downgrade a discovery URL to plaintext.

`GET /api/subbridges/inbox` is a per-device snapshot, not a relay. Only
the app performs [multi-host aggregation](subbridge-inbox.md).
