import 'package:codeaw/app_state.dart';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/history_cache.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/data/models.dart';
import 'package:codeaw/data/session_controller.dart';
import 'package:codeaw/data/sessions_model.dart';
import 'package:codeaw/data/timeline.dart';
import 'package:codeaw/data/tool_display.dart';
import 'package:codeaw/ui/chat/items.dart';
import 'package:codeaw/ui/common/app_theme.dart';
import 'package:codeaw/ui/files/file_view_page.dart';
import 'package:codeaw/ui/sessions/new_session_sheet.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';

class _MemoryStorage implements HistoryStorage {
  final values = <String, Map<String, dynamic>>{};
  @override
  Future<Map<String, dynamic>?> read(String host, String session) async =>
      values['$host/$session'];
  @override
  Future<void> write(
    String host,
    String session,
    Map<String, dynamic> value,
  ) async {
    values['$host/$session'] = value;
  }

  @override
  Future<void> remove(String host, String session) async {
    values.remove('$host/$session');
  }

  @override
  Future<void> clear(String host) async => values.clear();
}

class _FakeClient extends BridgeClient {
  _FakeClient()
    : super(
        HostConfig(
          name: 'PC',
          urls: ['ws://localhost/acp'],
          token: 'fixture',
          deviceId: 'fixture',
          deviceName: 'fixture',
        ),
      ) {
    status = ConnStatus.online;
    agents = [
      AgentInfo(
        id: 'antigravity',
        name: 'Antigravity CLI (ACP)',
        status: 'ready',
      ),
    ];
  }

  String? lastReadPath;
  List<Map<String, dynamic>> workspaceRoots = const [];

  @override
  void start() {}

  @override
  Future<dynamic> request(String method, [Map<String, dynamic>? params]) async {
    if (method == '_codeaw/workspaces/list') {
      return {'roots': workspaceRoots, 'allowAllPaths': false};
    }
    if (method == '_codeaw/fs/read') {
      lastReadPath = params!['path'] as String;
      return {'binary': false, 'size': 12, 'text': 'hello world\n'};
    }
    return <String, dynamic>{};
  }
}

void main() {
  test('normalizes URL-style Windows drive paths and deduplication keys', () {
    expect(normalizeBridgePath('/D:/proj/codeaw'), r'D:\proj\codeaw');
    expect(normalizeBridgePath('/d:/useless-script'), r'D:\useless-script');
    expect(
      normalizeBridgePath('/C:/Users/lolha/.gemini/steps/4/output.txt'),
      r'C:\Users\lolha\.gemini\steps\4\output.txt',
    );
    expect(normalizeBridgePath('/D:/'), r'D:\');
    expect(normalizeBridgePath('/home/user/codeaw'), '/home/user/codeaw');
    expect(normalizeBridgePath(r'D:\proj\codeaw'), r'D:\proj\codeaw');

    expect(
      bridgePathKey('/D:/proj/codeaw'),
      bridgePathKey(r'D:\proj\codeaw'),
    );
    expect(
      bridgePathKey('/d:/proj/codeaw/'),
      bridgePathKey(r'D:\proj\codeaw'),
    );
    expect(
      bridgePathKey('D:/proj/codeaw'),
      bridgePathKey(r'D:\proj\codeaw'),
    );

    expect(
      normalizeToolTitlePath(
        'File /D:/proj/codeaw/bridge/test/windows-update.test.ts',
        kind: 'read',
      ),
      r'File D:\proj\codeaw\bridge\test\windows-update.test.ts',
    );
    expect(
      normalizeToolTitlePath(
        'File /D:/proj/codeaw/bridge/test/windows-update.test.ts',
        kind: 'execute',
      ),
      'File /D:/proj/codeaw/bridge/test/windows-update.test.ts',
    );
    expect(
      toolTitle(
        title: 'File /C:/Users/lolha/output.txt',
        kind: 'read',
      ),
      r'File C:\Users\lolha\output.txt',
    );
  });

  testWidgets(
    'new session folder list deduplicates leading-slash and native Windows cwds',
    (tester) async {
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);

      final client = _FakeClient()
        ..workspaceRoots = [
          {'path': r'D:\proj\codeaw', 'source': 'config'},
          {'path': '/D:/proj/PixelXpert-Next', 'source': 'config'},
        ];
      final cache = HistoryCache(client.host, storage: _MemoryStorage());
      final sessions = SessionsModel(client, cache: cache)
        ..sessions = [
          SessionSummary.fromJson({
            'sessionId': 'claude:1',
            'cwd': r'D:\proj\codeaw',
          }),
          SessionSummary.fromJson({
            'sessionId': 'antigravity:2',
            'cwd': '/D:/proj/codeaw',
          }),
          SessionSummary.fromJson({
            'sessionId': 'antigravity:3',
            'cwd': '/D:/proj/PixelXpert-Next',
          }),
          SessionSummary.fromJson({
            'sessionId': 'claude:4',
            'cwd': r'D:\proj\PixelXpert-Next',
          }),
        ];
      final state = AppState(HostStore(), openSession: (_) {})
        ..client = client
        ..sessions = sessions;

      await tester.pumpWidget(
        AppScope(
          state: state,
          child: MaterialApp(
            theme: codeawTheme(Brightness.light),
            home: Builder(
              builder: (context) => Scaffold(
                body: TextButton(
                  onPressed: () => showNewSessionSheet(context),
                  child: const Text('開新聊天'),
                ),
              ),
            ),
          ),
        ),
      );

      await tester.tap(find.text('開新聊天'));
      await tester.pumpAndSettle();

      expect(find.text(r'D:\proj\codeaw'), findsOneWidget);
      expect(find.text(r'D:\proj\PixelXpert-Next'), findsOneWidget);
      expect(find.text('/D:/proj/codeaw'), findsNothing);
      expect(find.text('/D:/proj/PixelXpert-Next'), findsNothing);

      await tester.pumpWidget(const SizedBox.shrink());
      state.dispose();
    },
  );

  testWidgets(
    'cached and live Antigravity tool locations and FileViewPage normalize leading-slash paths',
    (tester) async {
      final client = _FakeClient();
      final controller = SessionController(client, 'antigravity:test');
      addTearDown(controller.dispose);

      // Simulate restoring a cached timeline that already stored `/D:/...` from before the fix.
      final snapshot = Timeline().toSnapshot()
        ..['items'] = [
          {
            'key': 'tool:c1',
            'type': 'tool',
            'id': 'c1',
            'title': 'File /D:/proj/codeaw/bridge/test/windows-update.test.ts',
            'kind': 'read',
            'status': 'completed',
            'name': 'read_file',
            'locations': [
              {'path': '/D:/proj/codeaw/bridge/test/windows-update.test.ts'},
            ],
          },
        ];
      final restored = Timeline.fromSnapshot(snapshot);
      controller.timeline.replaceWith(restored);
      // Also apply a live tool_call_update with diff content and leading-slash paths.
      controller.timeline.apply('session/update', {
        'update': {
          'sessionUpdate': 'tool_call_update',
          'toolCallId': 'c2',
          'kind': 'edit',
          'status': 'completed',
          'name': 'edit_file',
          'title': 'File /D:/proj/codeaw/bridge/src/session/steps.ts',
          'locations': [
            {'path': '/D:/proj/codeaw/bridge/src/session/steps.ts'},
          ],
          'content': [
            {
              'type': 'diff',
              'path': '/D:/proj/codeaw/bridge/src/session/steps.ts',
              'oldText': 'a',
              'newText': 'b',
            },
          ],
        },
      });
      controller.timeline.flush();

      final state = AppState(HostStore(), openSession: (_) {})
        ..client = client
        ..loaded = true;
      addTearDown(state.dispose);

      final router = GoRouter(
        routes: [
          GoRoute(
            path: '/',
            builder: (_, _) => Scaffold(
              body: ListView(
                children: [
                  for (final item in controller.timeline.rootItems)
                    TimelineItemView(
                      key: ValueKey(item.key),
                      item: item,
                      controller: controller,
                      isLast: true,
                    ),
                ],
              ),
            ),
          ),
          GoRoute(
            path: '/file',
            builder: (_, route) => FileViewPage(
              path: route.uri.queryParameters['path']!,
              line: int.tryParse(route.uri.queryParameters['line'] ?? ''),
            ),
          ),
        ],
      );
      addTearDown(router.dispose);

      await tester.pumpWidget(
        AppScope(
          state: state,
          child: MaterialApp.router(routerConfig: router),
        ),
      );
      await tester.pumpAndSettle();

      const expected = r'D:\proj\codeaw\bridge\test\windows-update.test.ts';
      expect(find.text('File $expected'), findsOneWidget);
      expect(find.textContaining('/D:/'), findsNothing);

      // Expand tool card and tap the file chip.
      await tester.tap(find.text('File $expected'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('windows-update.test.ts'));
      await tester.pumpAndSettle();

      expect(client.lastReadPath, expected);
      expect(find.text(expected), findsOneWidget);
      expect(find.textContaining('/D:/'), findsNothing);

      // Direct navigation with a raw `/D:/...` path also normalizes before reading.
      router.push(
        '/file?path=${Uri.encodeQueryComponent('/C:/Users/lolha/output.txt')}',
      );
      await tester.pumpAndSettle();
      expect(client.lastReadPath, r'C:\Users\lolha\output.txt');
      expect(find.text(r'C:\Users\lolha\output.txt'), findsOneWidget);

      await tester.pumpWidget(const SizedBox.shrink());
    },
  );
}
