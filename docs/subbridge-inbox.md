# All Bridges

Open the computer switcher and choose **所有電腦 · All Bridges**. This is an
optional view, not a new home screen. On native clients it queries each saved,
identified Bridge directly. Web clients stay on their serving origin. Tap a
computer chip to open that computer, or select a row to go straight to its
owner and item. Tap a filter again to see all categories.

- **待處理** lists pending permission and input requests, earliest expiry first.
  Tap to inspect the original chat. Listing or opening a request never approves
  it. The normal permission UI, device checks, timeouts and first-answer rules
  still apply.
- **對話** shows active and recently completed conversations, with running
  conversations first. This is a recent-work summary, not an archive search.
  Each Bridge reads its last 50 runtime records (newest per chat), plus live
  activity. It does not start ACP processes or read transcripts to build the
  snapshot. Open the computer's ordinary conversation list for older history.
- **背景任務** shows non-archived Companion tasks and their latest attempt.
  Selecting one opens the Tasks tab with that task first and expanded.
- **終端機** lists running tabs owned by this device only. Selecting a tab
  attaches by terminal ID, never by directory. A stale ID does not create a
  shell. The backend label distinguishes PTY and tmux; see
  [terminal persistence](subbridge-terminals.md).

## Data and failure boundaries

`GET /api/subbridges/inbox` is an authenticated, `no-store` read on **one**
Bridge, available to authorized local and imported devices. It returns
`{bridgeId, pending, conversations, tasks, terminals, unavailable}`. This
projection contains item IDs, labels, statuses and timestamps, not task prompts,
tool arguments, approval choices, terminal output, device tokens or database
files. Each ID belongs to the returned `bridgeId`. The app checks that ID and
uses the saved profile's own credential and verified transport for that origin.
No node forwards the device credential or acts as a required aggregator.

The app keeps these summaries in memory for this view only. It refreshes on
entry, on changes to the saved computer list, on pull-to-refresh, and every
30 seconds while visible in the foreground (periodic polling is disabled
in Data Saver). Up to four computers are queried at a time. Failed nodes
show separately; a failed read is not evidence of an empty queue. A Bridge
can return a partial snapshot if its runtime, task store, or terminal
discovery is unavailable. A failed verification never falls back to sending
the credential in plaintext.

If Main is offline, previously authorized computers can still be reached
directly. Selecting an item checks the current saved pairing, opens the normal
client and waits for initialization before resolving a local item ID. Revoked,
forgotten or replaced credentials cannot be revived by a stale row. Revocation
during a partition follows the [ordinary trust rules](subbridge.md).

Delegation grants are separate. On the initiating Bridge, a directly paired
device can open **管理 Subbridge → 跨電腦委派授權** to review, create or revoke
policies and inspect recent audit entries. See [MCP delegation](subbridge-mcp.md).

## Verification

From `bridge/`, run `npm test -- test/subbridge-inbox.test.ts`. From `app/`,
run `flutter test test/all_bridges_test.dart test/terminal_page_test.dart
test/host_switch_test.dart test/subbridge_e2e_test.dart`. The end-to-end test
requires the sibling Bridge's Node dependencies; it stops Main and uses the
remote inbox to recover and interact with the original terminal.
