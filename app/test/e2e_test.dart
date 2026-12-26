/// End-to-end: the app's BridgeClient + SessionController against a real bridge running the
/// scriptable fake agent (bridge/scripts/dev-bridge.ts). Needs Node and `npm install` in ../bridge.
@Tags(['e2e'])
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/data/session_controller.dart';
import 'package:codeaw/data/timeline.dart';
import 'package:codeaw/data/terminal_controller.dart';
import 'package:flutter_test/flutter_test.dart';

Future<void> until(bool Function() cond, {Duration timeout = const Duration(seconds: 10)}) async {
  final end = DateTime.now().add(timeout);
  while (!cond()) {
    if (DateTime.now().isAfter(end)) throw TimeoutException('condition not met');
    await Future<void>.delayed(const Duration(milliseconds: 20));
  }
}

String agentText(SessionController c) =>
    c.timeline.items.whereType<MessageItem>().where((m) => m.role == MessageRole.agent).map((m) => m.text).join('|');

void main() {
  late Process bridge;
  late Map<String, dynamic> info;
  final cleanups = <void Function()>[];

  setUpAll(() async {
    bridge = await Process.start('node', ['--import', 'tsx', 'scripts/dev-bridge.ts'], workingDirectory: '../bridge');
    bridge.stderr.drain<void>();
    final line = await bridge.stdout.transform(utf8.decoder).transform(const LineSplitter()).firstWhere((l) => l.startsWith('{')).timeout(const Duration(seconds: 30));
    info = jsonDecode(line) as Map<String, dynamic>;
  });

  tearDownAll(() async {
    for (final c in cleanups) {
      c();
    }
    await bridge.stdin.close();
    await bridge.exitCode.timeout(const Duration(seconds: 8), onTimeout: () {
      bridge.kill();
      return -1;
    });
  });

  BridgeClient connect() {
    final client = BridgeClient(HostConfig(name: 'test', urls: [info['url'] as String], token: info['token'] as String, deviceId: info['deviceId'] as String, deviceName: 'flutter-test'))..start();
    cleanups.add(client.dispose);
    return client;
  }

  test('creates a session, streams, answers a permission, survives a dropped connection', () async {
    final client = connect();
    await client.connected.first.timeout(const Duration(seconds: 15));
    expect(client.agents.map((a) => a.id), ['fake']);
    final hub = SessionHub(client);
    cleanups.add(hub.dispose);

    final cwd = info['home'] as String;
    final resp = await client.request('session/new', {
      'cwd': cwd,
      'mcpServers': const [],
      '_meta': {
        'codeaw': {'agentId': 'fake'},
      },
    }) as Map<String, dynamic>;
    final id = resp['sessionId'] as String;
    final c = hub.adopt(id, cwd, resp);
    expect(c.configOptions.single.currentLabel, 'Ask');

    await c.send([
      {'type': 'text', 'text': 'echo hi there'},
    ]);
    await until(() => agentText(c).contains('hi there') && c.timeline.state == 'idle');
    expect(c.timeline.items.whereType<MessageItem>().first.text, 'echo hi there');

    unawaited(c.send([
      {'type': 'text', 'text': 'perm'},
    ]));
    await until(() => c.pending.isNotEmpty);
    final req = c.pending.values.single;
    expect(req.title, 'rm -rf build');
    c.answerPermission(req, 'allow');
    await until(() => agentText(c).contains('allowed') && c.timeline.state == 'idle');
    expect(c.timeline.items.whereType<PermissionItem>().single.by, 'dev'); // the bridge's name for this device token

    // Drop the socket mid-turn; the turn keeps running on the bridge and the controller
    // catches up with a delta replay after the automatic reconnect.
    unawaited(c.send([
      {'type': 'text', 'text': 'slow 25'},
    ]));
    await until(() => agentText(c).contains('3 '));
    final before = c.lastSeq;
    await client.debugDropConnection();
    await until(() => !client.isOnline, timeout: const Duration(seconds: 5));
    client.reconnectNow();
    await until(() => client.isOnline && c.attached, timeout: const Duration(seconds: 15));
    await until(() => c.timeline.state == 'idle' && agentText(c).contains('24 '));
    expect(c.lastSeq, greaterThan(before));
    final slow = c.timeline.items.whereType<MessageItem>().where((m) => m.role == MessageRole.agent && m.text.startsWith('0 1 2')).single;
    expect(slow.text, List.generate(25, (i) => '$i ').join());
    final streamed = c.timeline.items.whereType<TurnSummaryItem>().last;
    expect(streamed.tokensPerSecondAt(DateTime.now()), greaterThan(0));

    // The second device gets a single folded reply but must show the same TPS.
    final other = connect();
    await other.connected.first.timeout(const Duration(seconds: 15));
    final hub2 = SessionHub(other);
    cleanups.add(hub2.dispose);
    final c2 = hub2.open(id, cwd: cwd);
    await until(() => c2.attached && !c2.loading);
    c2.timeline.flush();
    c.timeline.flush();
    expect(c2.timeline.debugSnapshot()['items'], c.timeline.debugSnapshot()['items']);
    expect(c2.lastSeq, c.lastSeq);
  });

  test('compresses the socket and pages a long history newest-first into the same timeline', () async {
    // dart:io's WebSocket.extensions is always empty, so shake hands with the
    // offer it sends by default (CompressionOptions.compressionDefault).
    final http = HttpClient();
    final handshake = await http.getUrl(Uri.parse((info['url'] as String).replaceFirst('ws', 'http')));
    handshake.headers
      ..set(HttpHeaders.authorizationHeader, 'Bearer ${info['token']}')
      ..set(HttpHeaders.connectionHeader, 'Upgrade')
      ..set(HttpHeaders.upgradeHeader, 'websocket')
      ..set('Sec-WebSocket-Key', base64Encode(List.filled(16, 7)))
      ..set('Sec-WebSocket-Version', '13')
      ..set('Sec-WebSocket-Extensions', 'permessage-deflate; client_max_window_bits');
    final upgraded = await handshake.close();
    expect(upgraded.statusCode, HttpStatus.switchingProtocols);
    expect(upgraded.headers.value('sec-websocket-extensions'), startsWith('permessage-deflate'));
    (await upgraded.detachSocket()).destroy();
    http.close(force: true);

    final client = connect();
    await client.connected.first.timeout(const Duration(seconds: 15));
    final hub = SessionHub(client);
    cleanups.add(hub.dispose);
    final cwd = info['home'] as String;
    final resp = await client.request('session/new', {
      'cwd': cwd,
      'mcpServers': const [],
      '_meta': {
        'codeaw': {'agentId': 'fake'},
      },
    }) as Map<String, dynamic>;
    final id = resp['sessionId'] as String;
    final c = hub.adopt(id, cwd, resp);
    for (var i = 0; i < 12; i++) {
      await c.send([
        {'type': 'text', 'text': 'echo turn $i ${'內容' * 1000}'},
      ]);
      await until(() => agentText(c).contains('turn $i ') && c.timeline.state == 'idle');
    }

    final other = connect();
    await other.connected.first.timeout(const Duration(seconds: 15));
    final saver = SessionHub(other, dataSaver: () => true);
    cleanups.add(saver.dispose);
    final c2 = saver.open(id, cwd: cwd);
    await until(() => c2.attached && !c2.loading);
    expect(c2.hasOlder, isTrue);
    final firstPage = c2.timeline.items.whereType<MessageItem>().length;
    expect(firstPage, lessThan(c.timeline.items.whereType<MessageItem>().length));
    expect(agentText(c2), contains('turn 11 '));
    var pages = 0;
    while (c2.hasOlder) {
      await c2.loadOlder();
      await until(() => !c2.loadingOlder);
      pages++;
    }
    expect(pages, greaterThan(1));
    c.timeline.flush();
    c2.timeline.flush();
    expect(c2.timeline.debugSnapshot()['items'], c.timeline.debugSnapshot()['items']);
  });

  test('terminal streams, reattaches without duplicates, and restarts after shell exit', () async {
    final client = connect();
    await client.connected.first.timeout(const Duration(seconds: 15));
    final hub = TerminalHub(client);
    cleanups.add(hub.dispose);
    await hub.show(cwd: info['home'] as String);
    expect(hub.error, isNull);
    expect(hub.active, isNotNull);
    final c = hub.active!;
    await until(() => c.canInput || c.error != null);
    expect(c.error, isNull);
    expect(c.canInput, isTrue);
    final id = c.terminalId;
    await until(() => Platform.isWindows ? c.terminal.buffer.getText().contains('> ') : c.lastSeq > 0);
    await c.write(Platform.isWindows ? "Write-Output ('flutter-' + 'terminal')\r" : "printf 'flutter-%s\\n' terminal\r");
    await until(() => c.terminal.buffer.getText().contains('flutter-terminal'));
    final seq = c.lastSeq;
    await client.debugDropConnection();
    await until(() => !client.isOnline);
    expect(c.canInput, isFalse);
    client.reconnectNow();
    await until(() => c.canInput, timeout: const Duration(seconds: 15));
    expect(c.terminalId, id);
    expect(c.lastSeq, greaterThanOrEqualTo(seq));
    expect('flutter-terminal'.allMatches(c.terminal.buffer.getText()), hasLength(1));
    await c.write('node -e "console.log(\'busy-\' + \'started\');setInterval(()=>{},1000)"\r');
    await until(() => c.terminal.buffer.getText().contains('busy-started'));
    await c.write('\x03');
    await until(() => RegExp(r'[>$#%]\s*$').hasMatch(c.terminal.buffer.getText()));
    await c.write('exit 3\r');
    await until(() => c.exited);
    expect(c.exitCode, 3);
    expect(c.canInput, isFalse);
    await c.restart();
    expect(c.terminalId, isNot(id));
    expect(c.canInput, isTrue);
    c.detach();
  });

  test('uploads files for the agent and finds project files for @ mentions', () async {
    final client = connect();
    await client.connected.first.timeout(const Duration(seconds: 15));
    final file = await client.upload('筆記 1.md', Uint8List.fromList(utf8.encode('# 計畫')), mimeType: 'text/markdown');
    expect(file.name, '筆記 1.md');
    expect(file.mimeType, 'text/markdown');
    expect(Uri.parse(file.uri).toFilePath(windows: Platform.isWindows), file.path);
    expect((await client.request('_codeaw/fs/read', {'path': file.path}) as Map)['text'], '# 計畫');
    final home = info['home'] as String;
    File('$home/notes/plan.md')
      ..createSync(recursive: true)
      ..writeAsStringSync('plan');
    final c = SessionController(client, 'fake:search', cwd: home);
    cleanups.add(c.dispose);
    expect((await c.searchFiles('plan')).first.relative, 'notes/plan.md');
  });

  test('presents what an agent shows, suggests and announces through the bridge tools', () async {
    final client = connect();
    await client.connected.first.timeout(const Duration(seconds: 15));
    final hub = SessionHub(client);
    cleanups.add(hub.dispose);
    final cwd = info['home'] as String;
    final resp = await client.request('session/new', {
      'cwd': cwd,
      'mcpServers': const [],
      '_meta': {
        'codeaw': {'agentId': 'fake'},
      },
    }) as Map<String, dynamic>;
    final id = resp['sessionId'] as String;
    final c = hub.adopt(id, cwd, resp);
    Future<void> ask(String text) async {
      final replies = agentText(c).length;
      await c.send([
        {'type': 'text', 'text': text},
      ]);
      await until(() => agentText(c).length > replies && c.timeline.state == 'idle');
    }

    // A file outside every workspace becomes readable once the agent shows it.
    final outside = Directory.systemTemp.createTempSync('codeaw-e2e-shown-');
    cleanups.add(() => outside.deleteSync(recursive: true));
    final report = File('${outside.path}${Platform.pathSeparator}report.txt')..writeAsStringSync('all green');
    Future<int> status() async {
      final request = await HttpClient().getUrl(client.httpUri('/api/fs/raw', {'path': report.path}));
      client.authHeaders.forEach(request.headers.set);
      final response = await request.close();
      await response.drain<void>();
      return response.statusCode;
    }

    expect(await status(), 403);
    await ask('mcp show_files ${jsonEncode({
      'title': 'Results',
      'files': [
        {'path': report.path, 'caption': 'Nightly'},
      ],
    })}');
    final files = c.timeline.items.whereType<CardItem>().single;
    expect(files.kind, 'files');
    expect(files.card['title'], 'Results');
    expect(files.files.single, containsPair('name', 'report.txt'));
    expect(files.files.single, containsPair('size', 9));
    expect(files.files.single, containsPair('caption', 'Nightly'));
    expect(await status(), 200);
    expect((await client.request('_codeaw/fs/read', {'path': files.files.single['path']}) as Map)['text'], 'all green');
    // Its own tools never ask the user for permission.
    expect(c.timeline.items.whereType<PermissionItem>(), isEmpty);

    await ask('mcp-perm suggest_replies {"replies":["Yes","No"]}');
    expect(c.timeline.suggestedReplies, ['Yes', 'No']);
    expect(c.pending, isEmpty);
    expect(c.timeline.items.whereType<PermissionItem>(), isEmpty);

    // On another screen of the app: this device is asked to show the notice and confirms.
    final notices = <Map<String, dynamic>>[];
    client.onNotice = (notice) {
      notices.add(notice);
      return true;
    };
    client.setForeground(true);
    await ask('mcp notify {"message":"Build finished","title":"CI"}');
    expect(notices.single, containsPair('sessionId', id));
    expect(notices.single, containsPair('message', 'Build finished'));
    expect(notices.single, containsPair('title', 'CI'));
    expect(notices.single, containsPair('agentName', 'Fake'));
    expect(agentText(c), contains("Sent to the user's connected devices"));
    // Sending a prompt answered the earlier offer.
    expect(c.timeline.suggestedReplies, isEmpty);

    // Reading the chat: the card in the conversation is enough.
    client.setForeground(true, activeSessionId: id);
    await ask('mcp notify {"message":"Still here"}');
    expect(notices, hasLength(1));
    expect(agentText(c), contains('has this chat open'));
    expect(c.timeline.items.whereType<CardItem>().map((card) => card.kind), ['files', 'replies', 'notice', 'notice']);

    // A second device replays the same cards.
    final other = connect();
    await other.connected.first.timeout(const Duration(seconds: 15));
    final otherHub = SessionHub(other);
    cleanups.add(otherHub.dispose);
    final replayed = otherHub.open(id, cwd: cwd);
    await replayed.attach();
    await until(() => replayed.timeline.items.whereType<CardItem>().length == 4);
    expect(replayed.timeline.items.whereType<CardItem>().first.card, files.card);
  });
}
