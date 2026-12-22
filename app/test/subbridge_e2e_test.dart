/// Run from app/ after installing the sibling Bridge's dev dependencies.
@Tags(['e2e'])
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:codeaw/app_state.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/data/inbox.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';

Future<void> until(bool Function() condition, String step) async {
  final end = DateTime.now().add(const Duration(seconds: 18));
  while (!condition()) {
    if (DateTime.now().isAfter(end)) throw TimeoutException(step);
    await Future<void>.delayed(const Duration(milliseconds: 50));
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test(
    'one pairing, direct switch and terminal replay with Main down',
    () async {
      // Use real HTTP on loopback, not the widget binding's stubbed responses.
      final overrides = HttpOverrides.current;
      HttpOverrides.global = null;
      addTearDown(() => HttpOverrides.global = overrides);
      FlutterSecureStorage.setMockInitialValues({});
      final node = await Process.start('node', [
        '--import',
        'tsx',
        '../app/test/fixtures/subbridge.mts',
      ], workingDirectory: '../bridge');
      unawaited(node.stderr.drain<void>());
      final lines = StreamIterator(
        node.stdout.transform(utf8.decoder).transform(const LineSplitter()),
      );
      addTearDown(() async {
        await node.stdin.close();
        await node.exitCode.timeout(
          const Duration(seconds: 10),
          onTimeout: () {
            node.kill();
            return -1;
          },
        );
        await lines.cancel();
      });
      node.stdin.writeln('pair');
      expect(
        await lines.moveNext().timeout(const Duration(seconds: 40)),
        isTrue,
      );
      final fixture = jsonDecode(lines.current) as Map<String, dynamic>;
      final main = await pairWithBridge(
        PairingLink(
          [fixture['url'] as String],
          fixture['code'] as String,
          null,
          bootstrap: fixture['bootstrap'] as String,
        ),
        'Flutter',
      );
      final app = AppState(HostStore(), openSession: (_) {});
      addTearDown(app.dispose);
      await app.setHost(main);
      await until(() => app.hosts.length == 2, 'synchronize device grant');
      final remote = app.hosts.last;
      expect(remote.importedFrom, main.bridgeId);
      expect(remote.bridgeId, fixture['id']);
      expect(remote.deviceId == main.deviceId, isFalse);
      expect(remote.token == main.token, isFalse);
      await app.setHost(remote);
      await until(() => app.client!.isOnline, 'open direct socket');
      expect(app.client!.httpUri('/api/uploads').scheme, 'https');
      await app.client!.upload('fixture.txt', Uint8List.fromList([65, 66, 67]));
      expect(app.client!.agents.single.id, 'fake');
      await app.subbridges!.refresh();
      expect(app.subbridges!.canManage, isFalse);
      await app.terminals!.show(cwd: fixture['home'] as String);
      final shell = app.terminals!.active!;
      await until(
        () => shell.canInput && shell.lastSeq > 0,
        'open native shell',
      );
      final terminalId = shell.terminalId;
      await shell.write(
        Platform.isWindows
            ? "Write-Output ('before-' + 'switch')\r"
            : "printf 'before-%s\\n' switch\r",
      );
      await until(
        () => shell.terminal.buffer.getText().contains('before-switch'),
        'interactive input',
      );
      await app.setHost(main);
      await until(() => app.client!.isOnline, 'return to main');
      node.stdin.writeln('stop-main');
      expect(
        await lines.moveNext().timeout(const Duration(seconds: 15)),
        isTrue,
      );
      expect(lines.current, 'stopped');
      await until(() => !app.client!.isOnline, 'main disconnected');
      final stored = await HostStore().load();
      final all = AllBridgesInbox();
      addTearDown(all.dispose);
      await all.refresh(stored.hosts);
      expect(all.nodes.first.status, InboxStatus.offline);
      expect(all.nodes.last.status, InboxStatus.online);
      final tab = all.nodes.last.rows.singleWhere((row) => row.kind == InboxKind.terminal);
      expect(tab.id, terminalId);
      expect(await app.activateInboxHost(all.nodes.last.host), isTrue);
      await until(() => app.client!.isOnline, 'direct access without Main');
      await app.terminals!.show(terminalId: tab.id);
      final restored = app.terminals!.active!;
      await until(() => restored.canInput, 'reattach shell');
      expect(restored.terminalId, terminalId);
      expect(
        restored.terminal.buffer.getText().contains('before-switch'),
        isTrue,
      );
      await restored.write(
        Platform.isWindows
            ? "Write-Output ('after-' + 'switch')\r"
            : "printf 'after-%s\\n' switch\r",
      );
      await until(
        () => restored.terminal.buffer.getText().contains('after-switch'),
        'input after shutdown',
      );
      await restored.close();
    },
    timeout: const Timeout(Duration(minutes: 3)),
  );
}
