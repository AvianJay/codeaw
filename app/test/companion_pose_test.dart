import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/data/session_controller.dart';
import 'package:codeaw/data/timeline.dart';
import 'package:codeaw/ui/companion/pet_motion.dart';
import 'package:codeaw/ui/companion/pet_performance.dart';
import 'package:codeaw/ui/companion/pet_pose.dart';
import 'package:codeaw/ui/companion/pet_sprite.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

const home = 'companion:home';

class Chat {
  Chat(this.tester) {
    client.status = ConnStatus.online;
    client.setForeground(true, activeSessionId: home);
    controller.attached = true;
    state('running');
  }

  Future<void> close() async {
    await tester.pumpWidget(const SizedBox());
    controller.dispose();
    client.dispose();
  }

  final WidgetTester tester;
  final client = BridgeClient(
    HostConfig(name: 'PC', urls: ['ws://localhost/acp'], token: 'x', deviceId: 'phone', deviceName: 'phone'),
  );
  late final controller = SessionController(client, home);
  PetSprite get pet => tester.widget<PetSprite>(find.byType(PetSprite));
  PetPose? get shown => tester.widgetList<PetPoseAccent>(find.byType(PetPoseAccent)).firstOrNull?.pose;

  void state(String value, {String run = 'r'}) => controller.onMessage(
    SessionMessage('_codeaw/event', {
      'sessionId': home,
      'event': {'type': 'state', 'state': value, 'runId': run},
    }),
  );

  Future<void> show({bool reduced = false, bool visible = true, bool allowed = true, PetPose? automatic}) =>
      tester.pumpWidget(
        MaterialApp(
          home: MediaQuery(
            data: MediaQueryData(disableAnimations: reduced),
            child: TickerMode(
              enabled: visible,
              child: Center(
                child: PetPerformance(
                  cues: controller.motions,
                  poses: controller.poses,
                  allowEffects: allowed,
                  automaticPose: automatic,
                  mood: activityMood(controller.timeline),
                  petId: null,
                  size: 52,
                ),
              ),
            ),
          ),
        ),
      );

  Future<void> select(String mode, {String session = home, String run = 'r'}) async {
    controller.onMessage(
      SessionMessage('_codeaw/companion/pose', {'sessionId': session, 'runId': run, 'mode': mode}),
    );
    await flush();
  }

  Future<void> play(String action) async {
    controller.onMessage(
      SessionMessage('_codeaw/companion/play', {
        'sessionId': home,
        'actions': [action],
      }),
    );
    await flush();
  }

  Future<void> flush() async {
    await tester.pump();
    await tester.pump();
  }
}

void main() {
  test('tool detail refines the visual only, respecting v1/v2 fallbacks', () {
    final timeline = Timeline()..setTurnState('running');
    for (final (kind, path, pose, real) in [
      ('read', null, PetPose.reading, PetMood.review),
      ('search', null, PetPose.searching, PetMood.review),
      ('edit', 'lib/main.dart', PetPose.coding, PetMood.working),
      ('edit', 'notes.md', PetPose.writing, PetMood.working),
      ('edit', null, null, PetMood.working),
    ]) {
      timeline.apply('session/update', {
        'update': {
          'sessionUpdate': 'tool_call',
          'toolCallId': 't',
          'kind': kind,
          'status': 'in_progress',
          'locations': [
            if (path != null) <String, dynamic>{'path': path},
          ],
        },
      });
      expect(PetPose.forActivity(timeline), pose);
      expect(activityMood(timeline), real);
    }
    timeline.setTurnState('requires_action');
    expect(PetPose.forActivity(timeline), isNull);
    expect(PetPose.coding.track.source(0, 2), atlasCell(7, 0));
    expect(PetPose.coding.track.source(0, 3), atlasCell(11, 0));
    expect(PetPose.searching.track.source(0, 1), atlasCell(0, 0));
    timeline.dispose();
  });

  testWidgets('a sequence temporarily interrupts a pose; auto or expiry restores the live activity', (
    tester,
  ) async {
    final chat = Chat(tester);
    await chat.show(automatic: PetPose.reading);
    for (final pose in PetPose.values) {
      await chat.select(pose.name);
      expect(chat.shown, pose);
      expect(chat.pet.mood, pose.track);
      expect(find.byIcon(pose.icon), findsOneWidget);
    }
    await chat.select('coding');
    expect(chat.pet.holdPose, isTrue);
    expect(chat.pet.performing, isFalse);
    expect(activityMood(chat.controller.timeline), PetMood.thinking);
    await chat.select('completed');
    expect(chat.shown, PetPose.coding);
    await chat.play('waving');
    expect(chat.pet.mood, PetMood.waving);
    expect(chat.shown, isNull);
    await tester.pump(const Duration(milliseconds: 501));
    expect(chat.shown, PetPose.coding);
    await chat.play('testing');
    expect(chat.pet.performing, isTrue);
    expect(chat.shown, PetPose.testing);
    await tester.pump(const Duration(seconds: 1));
    expect(chat.shown, PetPose.coding);
    await chat.select('auto');
    expect(chat.shown, PetPose.reading);
    await chat.select('thinking');
    await tester.pump(const Duration(seconds: 59));
    expect(chat.shown, PetPose.thinking);
    await tester.pump(const Duration(seconds: 1));
    expect(chat.shown, PetPose.reading);
    expect(chat.controller.timeline.items, isEmpty);
    await chat.close();
  });

  testWidgets('poses belong to the visible live run and never replay, persist or cross sessions', (
    tester,
  ) async {
    final chat = Chat(tester);
    await chat.show();
    await chat.select('coding', run: 'old');
    await chat.select('reading', session: 'companion:other');
    chat.client.setForeground(true, activeSessionId: 'another');
    await chat.select('coding');
    expect(chat.shown, isNull);
    chat.client.setForeground(true, activeSessionId: home);
    await chat.select('coding');
    expect(chat.shown, PetPose.coding);
    chat.state('running', run: 'next');
    await chat.flush();
    expect(chat.shown, isNull);
    await chat.select('testing', run: 'next');
    expect(chat.shown, PetPose.testing);
    chat.state('idle', run: 'next');
    await chat.select('coding', run: 'next');
    expect(chat.shown, isNull);
    chat.state('running');
    await chat.select('writing');
    chat.controller.onMessage(SessionMessage('_codeaw/replay', {'mode': 'full', 'sessionId': home}));
    await chat.select('reading');
    expect(chat.shown, isNull);
    await chat.close();
  });

  testWidgets('pending permissions, failure and disconnect always win and revoke an active pose', (
    tester,
  ) async {
    final chat = Chat(tester);
    await chat.show();
    for (final (value, real) in [('requires_action', PetMood.waiting), ('failed', PetMood.failed)]) {
      await chat.select('working');
      expect(chat.shown, PetPose.working);
      chat.state(value);
      await chat.show(automatic: PetPose.reading);
      await chat.select('coding');
      await chat.play('jumping');
      expect(chat.pet.mood, real);
      expect(chat.shown, isNull);
      chat.state('running');
      await chat.show();
      expect(chat.shown, isNull);
    }
    await chat.select('coding');
    chat.controller.detach();
    await chat.select('coding');
    expect(chat.shown, isNull);
    await chat.close();
  });

  testWidgets('reduced motion, paused, hidden and background views drop effects instead of resuming them', (
    tester,
  ) async {
    final chat = Chat(tester);
    await chat.show();
    for (final (reduced, visible, allowed) in [
      (true, true, true),
      (false, false, true),
      (false, true, false),
    ]) {
      await chat.select('working');
      await chat.show(reduced: reduced, visible: visible, allowed: allowed, automatic: PetPose.reading);
      await chat.select('coding');
      await chat.play('spin');
      expect(chat.shown, isNull);
      expect(chat.pet.performing, isFalse);
      await chat.show();
      expect(chat.shown, isNull);
    }
    await chat.select('working');
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    // Frames do not render while paused; check the first visible frame.
    await chat.select('coding');
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await chat.flush();
    expect(chat.shown, isNull);
    await chat.close();
  });
}
