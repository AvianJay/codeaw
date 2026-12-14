# Connected 3C / 3D verification — 2026-12-14

Independent working branches `connected/remote-delegation`. Starting
revisions: Codeaw master `0fbbcae`, Tako main `8f18677`. Shared grant commits
`e51f637` / `560b599`; implementation `70141f5` / `7810013`, Den migration
expectation `1767368`. No merge or deployment. This is a bounded sub-slice,
not full Phase 3C, 3D or 3E acceptance.

| Location | Automated check | Observed |
|---|---|---|
| Codeaw `bridge/` | `npm run typecheck && npm run build` | Pass, Node 24 |
| Codeaw `bridge/` | `npm test -- test/den-commands.test.ts test/den.test.ts test/runs.test.ts --maxWorkers=1` | 37 passed, including authenticated metadata, interrupted owner journal, policy and unpaired operation |
| Codeaw `app/` | `flutter test --no-pub -r expanded test/connected_tasks_test.dart test/runtime_inbox_test.dart` | 5 passed including local status, cancellation, emergency-stop confirmation, Inbox regressions |
| Tako app | `flutter test --no-pub -r expanded test/den/codeaw_commands_test.dart test/den/codeaw_test.dart` | 10 passed, including device → key → executor → encrypted dispatch → inspect and approve, wrong keys and stale authenticated result version |
| Tako `den/` | `dart analyze`, `dart test -j 1 -r expanded` | Clean analysis, 193 passed including v1/v5 migrations, existing cloud Runs, scoped credentials, duplicate, expiry, withdrawal, stale resource and revocation. A previous parallel suite hit a Dart VM segmentation fault; cause undetermined. Serial rerun after fixing an old migration version assertion passed. |
| Both apps | `dart analyze` on changed Dart sources/tests | Clean |
| Codeaw `bridge/` | `PUB_CACHE=$HOME/.pub-cache node scripts/den-commands-smoke.mjs ../../tako/den` | Pass with real local processes, see below |

Use adjacent checkouts, `npm ci` and `npm run build` in the Bridge, `dart pub get`
in Den and `flutter pub get` in the two app roots first. Flutter 3.41.6 /
Dart 3.11.4; Linux native-dependency caches and Clang were needed for Tako.
The older Flutter SDK selected compatible local SDK pins for Codeaw; no
lockfile change is proposed.

`bridge/scripts/den-commands-smoke.mjs` runs an isolated temporary Den and
Bridge on numeric loopback with a synthetic viewer, paired using the actual
CLI. `tako/tool/codeaw_commands_smoke.dart` uses the app's DenClient and
cryptography code. The test withdraws an offline task, re-submits one
identical envelope, restarts both processes, answers one precise operation
despite full local auto-accept, observes the verified result, links another
Run, answers a question, confirms cancellation while waiting and revokes
access during a live request. It checks call counts, that no v1 Runs are
silently published, and that the Den response lacks the fixture's plaintext.

The chat-completions upstream is a **mock** and UI tests use mocked RPC/HTTP.
No physical phone, Windows/DPAPI, paid model, production proxy, crash during an
external side effect or third-party billing guarantee was tested. In-flight
inference may still complete externally. ACP/existing session control,
pause/resume, model-initiated cross-device delegation, mobile background
push, file transfer, shared memory and connector/device execution are outside
this verification. See [operational limits](connected-commands.md).
