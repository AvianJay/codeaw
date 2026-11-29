import 'package:codeaw/app_state.dart';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/data/models.dart';
import 'package:codeaw/data/session_controller.dart';
import 'package:codeaw/ui/chat/composer.dart';
import 'package:codeaw/ui/settings/settings_page.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

class _FakeBridgeClient extends BridgeClient {
  _FakeBridgeClient({
    bool supportsAutoAccept = true,
    AutoAcceptConfig autoAccept = const AutoAcceptConfig(),
    List<AgentInfo>? agents,
  }) : super(
         HostConfig(
           name: 'Test PC',
           urls: ['ws://127.0.0.1:7860/acp'],
           token: 'test-token',
           deviceId: 'dev-1',
           deviceName: 'Phone',
         ),
       ) {
    status = ConnStatus.online;
    this.supportsAutoAccept = supportsAutoAccept;
    this.autoAccept = autoAccept;
    this.agents =
        agents ??
        [
          AgentInfo(id: 'claude', name: 'Claude Code', status: 'ready'),
          AgentInfo(id: 'codex', name: 'Codex', status: 'ready'),
        ];
  }

  final calls = <({String method, Map<String, dynamic>? params})>[];

  @override
  void start() {}

  void emitBridgeAutoAccept(AutoAcceptConfig next) {
    autoAccept = next;
    notifyListeners();
  }

  @override
  Future<dynamic> request(String method, [Map<String, dynamic>? params]) async {
    calls.add((method: method, params: params));
    if (method == '_codeaw/session/auto_accept') {
      final mode = AutoAcceptMode.parse(params?['mode']);
      return {
        'sessionId': params?['sessionId'],
        'mode': mode?.id,
        'effective': (mode ?? autoAccept.forAgent('claude')).id,
      };
    }
    if (method == '_codeaw/auto_accept/set') {
      var nextDefault = autoAccept.defaultMode;
      final nextAgents = Map<String, AutoAcceptMode>.from(autoAccept.agents);
      if (params?['default'] != null) {
        nextDefault = AutoAcceptMode.parse(params!['default'])!;
      }
      if (params?['agentId'] is String) {
        final id = params!['agentId'] as String;
        final mode = AutoAcceptMode.parse(params['mode']);
        if (mode == null) {
          nextAgents.remove(id);
        } else {
          nextAgents[id] = mode;
        }
      }
      return {
        'default': nextDefault.id,
        'agents': {for (final e in nextAgents.entries) e.key: e.value.id},
      };
    }
    if (method == '_codeaw/notify/info') {
      return {'enabled': false};
    }
    return {};
  }
}

class _MemoryHostStore extends HostStore {
  _MemoryHostStore(this._host);
  final HostConfig _host;

  @override
  Future<HostLibrary> load() async => HostLibrary(hosts: [_host]);

  @override
  Future<void> save(HostLibrary library) async {}
}

void main() {
  test('AutoAcceptConfig parses bridge metadata and resolves per-agent inheritance', () {
    final parsed = AutoAcceptConfig.fromJson({
      'default': 'edits',
      'agents': {'claude': 'tools', 'bad': 'unknown'},
    });
    expect(parsed, isNotNull);
    expect(parsed!.defaultMode, AutoAcceptMode.edits);
    expect(parsed.forAgent('claude'), AutoAcceptMode.tools);
    expect(parsed.forAgent('codex'), AutoAcceptMode.edits);
    expect(AutoAcceptConfig.fromJson(null), isNull);
  });

  testWidgets('ConfigBar hides chip on older bridges and updates per-chat and inherited modes', (tester) async {
    final oldClient = _FakeBridgeClient(supportsAutoAccept: false);
    final oldController = SessionController(oldClient, 'claude:s1');
    addTearDown(() {
      oldController.dispose();
      oldClient.dispose();
    });
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(body: ConfigBar(controller: oldController)),
      ),
    );
    expect(find.byKey(const ValueKey('auto-accept-chip')), findsNothing);

    final client = _FakeBridgeClient(
      supportsAutoAccept: true,
      autoAccept: const AutoAcceptConfig(
        defaultMode: AutoAcceptMode.off,
        agents: {'claude': AutoAcceptMode.edits},
      ),
    );
    final controller = SessionController(client, 'claude:s1');
    addTearDown(() {
      controller.dispose();
      client.dispose();
    });

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: ListenableBuilder(
            listenable: controller,
            builder: (_, _) => ConfigBar(controller: controller),
          ),
        ),
      ),
    );

    // Inherits agent default (`edits`).
    expect(find.byKey(const ValueKey('auto-accept-chip')), findsOneWidget);
    expect(find.text('自動：讀寫'), findsOneWidget);

    // Pick explicit `all` override for this chat.
    await tester.tap(find.byKey(const ValueKey('auto-accept-chip')));
    await tester.pumpAndSettle();
    expect(find.text('跟隨預設（讀寫與檔案）'), findsOneWidget);
    await tester.tap(find.text('全部接受'));
    await tester.pumpAndSettle();
    expect(client.calls.last.method, '_codeaw/session/auto_accept');
    expect(client.calls.last.params, {'sessionId': 'claude:s1', 'mode': 'all'});
    expect(find.text('自動：全部'), findsOneWidget);

    // Switch back to inheriting default.
    await tester.tap(find.byKey(const ValueKey('auto-accept-chip')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('跟隨預設（讀寫與檔案）'));
    await tester.pumpAndSettle();
    expect(client.calls.last.params, {'sessionId': 'claude:s1', 'mode': null});
    expect(find.text('自動：讀寫'), findsOneWidget);

    // Bridge-wide default broadcast immediately updates inheriting chats.
    client.emitBridgeAutoAccept(
      const AutoAcceptConfig(defaultMode: AutoAcceptMode.tools),
    );
    await tester.pump();
    expect(find.text('自動：工具'), findsOneWidget);
    await tester.pump(const Duration(seconds: 3));
  });

  testWidgets('SettingsPage edits global and per-agent bridge auto-accept defaults', (tester) async {
    final client = _FakeBridgeClient(
      supportsAutoAccept: true,
      autoAccept: const AutoAcceptConfig(defaultMode: AutoAcceptMode.off),
    );
    final state = AppState(
      _MemoryHostStore(client.host),
      openSession: (_) {},
      createClient: (_) => client,
    );
    await state.setHost(client.host);
    state.loaded = true;
    var disposed = false;
    addTearDown(() {
      if (!disposed) state.dispose();
    });

    await tester.pumpWidget(
      AppScope(
        state: state,
        child: const MaterialApp(home: SettingsPage()),
      ),
    );
    await tester.pumpAndSettle();

    final defaultTile = find.byKey(const ValueKey('settings-auto-accept-default'));
    await tester.scrollUntilVisible(defaultTile, 200);
    expect(defaultTile, findsOneWidget);
    await tester.tap(defaultTile);
    await tester.pumpAndSettle();
    await tester.tap(find.text('所有工具'));
    await tester.pumpAndSettle();

    expect(
      client.calls.where((c) => c.method == '_codeaw/auto_accept/set').last.params,
      {'default': 'tools'},
    );
    expect(client.autoAccept.defaultMode, AutoAcceptMode.tools);

    final claudeTile = find.byKey(const ValueKey('settings-auto-accept-agent-claude'));
    await tester.scrollUntilVisible(claudeTile, 200);
    await tester.tap(claudeTile);
    await tester.pumpAndSettle();
    await tester.tap(find.text('全部接受'));
    await tester.pumpAndSettle();

    expect(
      client.calls.where((c) => c.method == '_codeaw/auto_accept/set').last.params,
      {'agentId': 'claude', 'mode': 'all'},
    );
    expect(client.autoAccept.agents['claude'], AutoAcceptMode.all);

    // Clear per-agent override back to global default.
    await tester.tap(claudeTile);
    await tester.pumpAndSettle();
    await tester.tap(find.text('跟隨全域預設（所有工具）').last);
    await tester.pumpAndSettle();
    expect(
      client.calls.where((c) => c.method == '_codeaw/auto_accept/set').last.params,
      {'agentId': 'claude', 'mode': null},
    );
    expect(client.autoAccept.agents.containsKey('claude'), isFalse);

    await tester.pumpWidget(const SizedBox.shrink());
    disposed = true;
    state.dispose();
  });
}
