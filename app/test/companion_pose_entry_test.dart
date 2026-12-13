import 'package:codeaw/app_state.dart';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/companion.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/data/session_controller.dart';
import 'package:codeaw/ui/companion/companion_page.dart';
import 'package:codeaw/ui/companion/pet_performance.dart';
import 'package:codeaw/ui/companion/pet_pose.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets('in the actual companion header ACP text stays truthful while in-work pose switches', (t) async {
    const id = 'companion:home';
    t.view.physicalSize = const Size(390, 844);
    t.view.devicePixelRatio = 1;
    addTearDown(t.view.reset);
    final host = HostConfig(
      name: 'PC',
      urls: ['ws://fixture/acp'],
      token: 'fixture',
      deviceId: 'fixture',
      deviceName: 'phone',
    );
    final client = BridgeClient(host)
      ..status = ConnStatus.online
      ..companion = const CompanionBrief(
        enabled: true,
        configured: true,
        agentId: 'companion',
        name: 'Mia',
        homeSessionId: id,
      )
      ..setForeground(true, activeSessionId: id);
    final app = AppState(HostStore(), openSession: (_) {})
      ..host = host
      ..client = client
      ..companion = CompanionApi(client)
      ..hub = SessionHub(client)
      ..loaded = true;
    final c = app.hub!.adopt(id, '/work', {});
    void turn(String state) {
      c.onMessage(
        SessionMessage('_codeaw/event', {
          'sessionId': id,
          'event': {'type': 'state', 'state': state, 'runId': 'r'},
        }),
      );
      c.timeline.flush();
    }

    turn('running');
    await t.pumpWidget(
      AppScope(
        state: app,
        child: const MaterialApp(home: CompanionPage()),
      ),
    );
    await t.pump();
    await t.pump();
    expect(find.byType(PetPerformance), findsOneWidget);
    expect(find.text('正在想…'), findsOneWidget);
    c.onMessage(SessionMessage('_codeaw/companion/pose', {'sessionId': id, 'runId': 'r', 'mode': 'coding'}));
    await t.pump();
    await t.pump();
    expect(find.byIcon(Icons.code_rounded), findsOneWidget);
    expect(find.text('正在想…'), findsOneWidget);
    turn('requires_action');
    await t.pump();
    await t.pump();
    expect(find.text('等你回覆'), findsOneWidget);
    expect(find.byType(PetPoseAccent), findsNothing);
    await t.pumpWidget(const SizedBox());
    app.dispose();
  });
}
