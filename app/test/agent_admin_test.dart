import 'package:codeaw/app_state.dart';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/companion.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/ui/companion/board_tab.dart';
import 'package:codeaw/ui/settings/agent_config_page.dart';
import 'package:codeaw/ui/settings/agents_page.dart';
import 'package:codeaw/ui/settings/termux_page.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

class _AdminFakeClient extends BridgeClient {
  _AdminFakeClient()
      : super(
          HostConfig(
            name: 'Termux',
            urls: ['ws://127.0.0.1:7860/acp'],
            token: 't',
            deviceId: 'phone',
            deviceName: 'phone',
          ),
        ) {
    supportsAgentManagement = true;
    supportsTermux = true;
  }

  final calls = <Map<String, dynamic>>[];
  String codexToml = '# user comment\nmodel = "gpt-5.3"\n';
  bool serviceInstalled = false;
  bool serviceRunning = false;
  bool wakeLockHeld = false;
  bool bootInstalled = false;
  bool tmuxEnabled = false;

  @override
  Future<dynamic> request(String method, [Map<String, dynamic>? params]) async {
    calls.add({'method': method, ...?params});
    switch (method) {
      case '_codeaw/agents/manage/list':
        return {
          'agents': [
            {
              'id': 'codex',
              'name': 'Codex',
              'command': 'codex-acp',
              'args': <String>[],
              'env': <String, String>{},
              'enabled': true,
              'transport': 'acp',
              'mcp': true,
              'status': 'ready',
              'version': '2.18.0',
              'configFiles': [
                {
                  'id': 'config.toml',
                  'label': 'config.toml',
                  'description': 'Codex 原生設定',
                  'path': '/home/.codex/config.toml',
                  'exists': true,
                  'format': 'toml',
                  'category': 'config',
                  'sensitive': false,
                  'structuredKind': 'codex',
                },
                {
                  'id': 'auth.json',
                  'label': 'auth.json',
                  'description': 'Codex 驗證金鑰',
                  'path': '/home/.codex/auth.json',
                  'exists': true,
                  'format': 'json',
                  'category': 'credentials',
                  'sensitive': true,
                },
              ],
            },
          ],
          'bridgeConfigFiles': [
            {
              'id': 'config.yaml',
              'label': 'config.yaml',
              'description': 'Bridge config',
              'path': '/home/.codeaw/config.yaml',
              'exists': true,
              'format': 'yaml',
              'category': 'config',
              'sensitive': true,
            },
          ],
          'installer': {'state': 'idle', 'message': ''},
          'platform': {
            'os': 'android',
            'arch': 'arm64',
            'target': 'android-aarch64',
            'termux': true,
            'npmAvailable': true,
            'uvAvailable': false,
          },
        };
      case '_codeaw/agents/manage/catalog':
        return {
          'agents': [
            {
              'id': 'gemini',
              'name': 'Gemini CLI',
              'version': '0.74.1',
              'description': 'Google Gemini CLI agent',
              'configured': false,
              'kind': 'npx',
              'supported': true,
              'target': 'android-aarch64',
            },
          ],
          'platform': {
            'os': 'android',
            'arch': 'arm64',
            'target': 'android-aarch64',
            'termux': true,
            'npmAvailable': true,
            'uvAvailable': false,
          },
        };
      case '_codeaw/agents/manage/install':
        return {
          'state': 'succeeded',
          'agentId': params?['id'],
          'name': 'Gemini CLI',
          'version': '0.74.1',
          'message': 'Agent installed.',
        };
      case '_codeaw/agents/config/read':
        if (params?['fileId'] == 'auth.json') {
          return {
            'id': 'auth.json',
            'label': 'auth.json',
            'description': 'Codex 驗證金鑰',
            'path': '/home/.codex/auth.json',
            'exists': true,
            'format': 'json',
            'category': 'credentials',
            'sensitive': true,
            'content': '{"OPENAI_API_KEY": "sk-test"}',
            'revision': 'rev-auth-1',
          };
        }
        return {
          'id': 'config.toml',
          'label': 'config.toml',
          'description': 'Codex 原生設定',
          'path': '/home/.codex/config.toml',
          'exists': true,
          'format': 'toml',
          'category': 'config',
          'sensitive': false,
          'structuredKind': 'codex',
          'content': codexToml,
          'revision': 'rev-1',
          'structured': {
            'model': 'gpt-5.3',
            'model_reasoning_effort': 'high',
            'model_provider': '',
            'approval_policy': 'on-request',
            'sandbox_mode': 'workspace-write',
            'network_access': false,
          },
        };
      case '_codeaw/agents/config/write':
        codexToml = '${params?['content'] ?? ''}';
        return {'path': '/home/.codex/config.toml', 'revision': 'rev-2'};
      case '_codeaw/agents/config/patch':
        return {
          'path': '/home/.codex/config.toml',
          'content': 'model = "gpt-5.4"\n',
          'revision': 'rev-2',
          'structured': {
            'model': 'gpt-5.4',
            'model_reasoning_effort': 'high',
            'model_provider': '',
            'approval_policy': 'on-request',
            'sandbox_mode': 'workspace-write',
            'network_access': true,
          },
        };
      case '_codeaw/termux/status':
        return _termuxStatusPayload();
      case '_codeaw/termux/service':
        if (params?['action'] == 'install') serviceInstalled = true;
        if (params?['action'] == 'start') serviceRunning = true;
        return {
          'ok': true,
          'output': 'done ${params?['action']}',
          'status': _termuxStatusPayload(),
        };
      case '_codeaw/termux/wakelock':
        wakeLockHeld = params?['enabled'] == true;
        return {'ok': true, 'held': wakeLockHeld, 'status': _termuxStatusPayload()};
      case '_codeaw/termux/autostart':
        bootInstalled = params?['enabled'] == true;
        return {'ok': true, 'installed': bootInstalled, 'status': _termuxStatusPayload()};
      case '_codeaw/termux/tmux':
        tmuxEnabled = params?['enabled'] == true;
        return {'ok': true, 'enabled': tmuxEnabled, 'status': _termuxStatusPayload()};
      case '_codeaw/companion/orchestrator/get':
        return {
          'enabled': true,
          'tickets': [
            {
              'id': 'TASK-1',
              'title': 'Build Termux service',
              'description': 'Add runit',
              'status': 'up_next',
              'priority': 1,
            },
          ],
          'inbox': <Map<String, dynamic>>[],
          'runs': <Map<String, dynamic>>[],
        };
      case '_codeaw/companion/orchestrator/session/new':
        return {'sessionId': 'companion:orch-1', 'cwd': '/home/projects'};
      default:
        return <String, dynamic>{};
    }
  }

  Map<String, dynamic> _termuxStatusPayload() => {
        'prefix': '/data/data/com.termux/files/usr',
        'home': '/data/data/com.termux/files/home',
        'nodeVersion': 'v24.0.0',
        'tools': {
          'node': true,
          'npm': true,
          'git': true,
          'sv': true,
          'tmux': true,
          'wakeLock': true,
        },
        'packages': [
          {
            'id': 'termux-services',
            'label': 'Termux Services (runit)',
            'description': '背景守護程序管理',
            'installed': true,
          },
          {
            'id': 'python',
            'label': 'Python',
            'description': '執行 Python 腳本',
            'installed': false,
          },
        ],
        'service': {
          'name': 'codeaw-bridge-test',
          'dir': '/data/data/com.termux/files/usr/var/service/codeaw-bridge-test',
          'svAvailable': true,
          'installed': serviceInstalled,
          'running': serviceRunning,
          'statusText': serviceRunning ? 'run: ok' : '尚未啟動',
        },
        'boot': {
          'installed': bootInstalled,
          'path': '/data/data/com.termux/files/home/.termux/boot/codeaw-bridge.sh',
        },
        'wakeLock': {'supported': true, 'held': wakeLockHeld},
        'tmux': {'available': true, 'enabled': tmuxEnabled},
      };
}

Widget _wrap(_AdminFakeClient client, Widget child) {
  final state = AppState(HostStore(), openSession: (_) {})..client = client;
  return AppScope(
    state: state,
    child: MaterialApp(home: child),
  );
}

void main() {
  testWidgets('AgentsPage lists configured agents, config chips and ACP Registry installer', (tester) async {
    final client = _AdminFakeClient();
    await tester.pumpWidget(_wrap(client, const AgentsPage()));
    await tester.pumpAndSettle();

    expect(find.text('Codex 2.18.0'), findsOneWidget);
    expect(find.text('config.toml'), findsOneWidget);

    await tester.tap(find.text('安裝 Agent'));
    await tester.pumpAndSettle();

    expect(find.text('Gemini CLI 0.74.1'), findsOneWidget);
    await tester.tap(find.widgetWithText(FilledButton, '安裝'));
    await tester.pumpAndSettle();

    expect(
      client.calls.any((c) => c['method'] == '_codeaw/agents/manage/install' && c['id'] == 'gemini'),
      isTrue,
    );
  });

  testWidgets('AgentConfigPage edits Codex structured defaults and raw config.toml + gates auth.json', (tester) async {
    final client = _AdminFakeClient();
    await tester.pumpWidget(_wrap(client, const AgentConfigPage(agentId: 'codex')));
    await tester.pumpAndSettle();

    // Switch to structured defaults tab
    await tester.tap(find.text('快速設定'));
    await tester.pumpAndSettle();
    expect(find.text('/home/.codex/config.toml'), findsOneWidget);
    await tester.drag(find.byType(ListView), const Offset(0, -450));
    await tester.pumpAndSettle();
    await tester.tap(find.text('寫入 config.toml'));
    await tester.pumpAndSettle();
    expect(
      client.calls.any((c) => c['method'] == '_codeaw/agents/config/patch'),
      isTrue,
    );

    // Switch to raw native config files tab
    await tester.tap(find.text('原生設定檔'));
    await tester.pumpAndSettle();
    expect(find.textContaining('model = "gpt-5.3"'), findsOneWidget);

    // Select sensitive auth.json -> gated behind reveal button
    await tester.tap(find.widgetWithText(ChoiceChip, 'auth.json'));
    await tester.pumpAndSettle();
    expect(find.text('顯示並編輯'), findsOneWidget);
    await tester.tap(find.text('顯示並編輯'));
    await tester.pumpAndSettle();
    expect(find.textContaining('OPENAI_API_KEY'), findsOneWidget);
  });

  testWidgets('TermuxPage controls runit service, Wake Lock and Termux:Boot autostart', (tester) async {
    final client = _AdminFakeClient();
    await tester.pumpWidget(_wrap(client, const TermuxPage()));
    await tester.pumpAndSettle();

    expect(find.text('在 Termux 安裝其他 Agent'), findsOneWidget);
    await tester.tap(find.text('安裝 runit 服務'));
    await tester.pumpAndSettle();
    expect(
      client.calls.any((c) => c['method'] == '_codeaw/termux/service' && c['action'] == 'install'),
      isTrue,
    );

    await tester.tap(find.text('Wake Lock 喚醒鎖'));
    await tester.pumpAndSettle();
    expect(
      client.calls.any((c) => c['method'] == '_codeaw/termux/wakelock' && c['enabled'] == true),
      isTrue,
    );
  });

  testWidgets('OrchestratorBoardTab shows dedicated Orchestrator session controls', (tester) async {
    final client = _AdminFakeClient();
    final api = CompanionApi(client);
    addTearDown(api.dispose);
    await tester.pumpWidget(_wrap(client, OrchestratorBoardTab(api: api)));
    await tester.pumpAndSettle();

    expect(find.text('獨立 Orchestrator 工作階段'), findsOneWidget);
    expect(find.text('開 Orchestrator 處理'), findsOneWidget);
  });
}
