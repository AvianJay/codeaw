import 'package:codeaw/app_state.dart';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/companion.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/data/session_controller.dart';
import 'package:codeaw/data/timeline.dart';
import 'package:codeaw/ui/chat/items.dart';
import 'package:codeaw/ui/companion/companion_manage.dart';
import 'package:codeaw/ui/companion/pet_performance.dart';
import 'package:codeaw/ui/companion/pet_sprite.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

// Synthetic eight-cell test grid. No live image provider.
const _grid =
    'iVBORw0KGgoAAAANSUhEUgAAAIAAAABACAYAAADS1n9/AAAAzUlEQVR42u3SMQ0AIADEwJfBhhOc4F8G4OJDckOr4JLkNJvlVrldLgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD8AWC8FZvlVrldDgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAvAFx2NDJKMhoWcgAAAABJRU5ErkJggg==';
const _home = 'companion:home';

class _Client extends BridgeClient {
  _Client()
    : super(
        HostConfig(
          name: 'PC',
          urls: ['ws://localhost/acp'],
          token: 'x',
          deviceId: 'phone',
          deviceName: 'phone',
        ),
      );
  final calls = <String>[];
  final charges = <Map<String, dynamic>>[];
  final saves = <Map<String, dynamic>>[];
  bool unavailable = false;
  @override
  Future<dynamic> request(String method, [Map<String, dynamic>? params]) async {
    calls.add(method);
    switch (method) {
      case '_codeaw/companion/art/review':
        expect(params, {'sessionId': _home, 'draftId': 'd'});
        if (unavailable) return {};
        return {
          'enabled': true,
          'configured': true,
          'supportsAnimations': true,
          'provider': 'cpa',
          'baseUrl': 'https://images.example.test/v1',
          'artDrafts': [
            {
              'id': 'd',
              'kind': 'animation',
              'target': 'idle',
              'action': 'spin',
              'prompt': 'A tiny mint robot',
            },
          ],
        };
      case '_codeaw/companion/models':
        return {
          'imageModels': ['flux', 'gpt-image-2.6'],
        };
      case '_codeaw/companion/animation/generate':
        charges.add(params!);
        return {
          'image': _grid,
          'action': params['action'],
          'columns': 4,
          'rows': 2,
        };
      case '_codeaw/companion/configure':
        saves.add(params!['settings'] as Map<String, dynamic>);
        return {
          'persona': {'petId': 'new-pet'},
        };
    }
    return {};
  }
}

Future<_Client> _render(
  WidgetTester tester, {
  bool expired = false,
  bool unavailable = false,
}) async {
  await tester.binding.setSurfaceSize(const Size(375, 760));
  addTearDown(() => tester.binding.setSurfaceSize(null));
  final client = _Client()..unavailable = unavailable;
  final controller = SessionController(client, _home);
  final app = AppState(HostStore(), openSession: (_) {})
    ..companion = CompanionApi(client);
  addTearDown(() {
    controller.dispose();
    app.dispose();
    client.dispose();
  });
  controller.timeline
    ..apply('_codeaw/event', {
      'event': {
        'type': 'card',
        'cardId': 'c',
        'card': {
          'kind': 'companion_art',
          'draftId': 'd',
          'animated': true,
          'target': 'idle',
          'expiresAt': expired
              ? 1
              : DateTime.now()
                    .add(const Duration(minutes: 30))
                    .millisecondsSinceEpoch,
        },
      },
    })
    ..flush();
  final card = chatTimelineLayout(controller).items.single;
  expect(card, isA<CardItem>());
  await tester.pumpWidget(
    AppScope(
      state: app,
      child: MaterialApp(
        home: Scaffold(
          body: ListView(
            children: [
              TimelineItemView(
                item: card,
                controller: controller,
                isLast: true,
              ),
            ],
          ),
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
  return client;
}

void main() {
  testWidgets(
    'in-chat proposal selects the image model and target, confirms once, then previews and saves only the avatar',
    (tester) async {
      final c = await _render(tester);
      expect(find.text('要產生待機動畫嗎？'), findsOneWidget);
      expect(find.text('A tiny mint robot'), findsOneWidget);
      expect(
        find.textContaining('gpt-image-2.6 · images.example.test'),
        findsOneWidget,
      );
      expect(find.textContaining('可能收費'), findsOneWidget);
      expect(c.charges, isEmpty);
      expect(c.saves, isEmpty);
      await tester.tap(find.text('確認產生'));
      await tester.pump();
      for (var i = 0; i < 250 && find.text('套用並儲存').evaluate().isEmpty; i++) {
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 20)),
        );
        await tester.pump(const Duration(milliseconds: 20));
      }
      expect(find.byType(CompanionSettingsForm), findsNothing);
      expect(c.charges.single, containsPair('model', 'gpt-image-2.6'));
      expect(c.charges.single['action'], 'spin');
      expect(c.charges.single['prompt'], 'A tiny mint robot');
      expect(c.charges.single['artReview'], {
        'draftId': 'd',
        'sessionId': _home,
        'expectedProvider': 'cpa',
        'expectedPetId': null,
      });
      expect(c.saves, isEmpty);
      expect(
        tester.widget<PetSprite>(find.byType(PetSprite)).mood,
        PetMood.idle,
      );
      await tester.tap(find.text('套用並儲存'));
      await tester.pumpAndSettle();
      expect(c.saves.single.keys, unorderedEquals(['animation', 'artReview']));
      expect(c.saves.single['artReview'], c.charges.single['artReview']);
      expect(c.charges, hasLength(1));
      expect(find.text('已套用到夥伴頭像'), findsOneWidget);
    },
  );

  testWidgets(
    'editing then cancelling in chat never dispatches a paid request',
    (tester) async {
      final c = await _render(tester);
      await tester.tap(find.text('修改提案'));
      await tester.pumpAndSettle();
      expect(find.text('夥伴已選擇：轉圈 → 待機'), findsOneWidget);
      await tester.tap(find.text('取消'));
      await tester.pumpAndSettle();
      expect(c.charges, isEmpty);
      expect(c.saves, isEmpty);
    },
  );

  testWidgets('expired history never even fetches a proposal', (tester) async {
    final c = await _render(tester, expired: true);
    expect(find.text('繪圖提案已結束'), findsOneWidget);
    expect(c.calls, isEmpty);
  });

  testWidgets('a missing or cross-session reference has no generate button', (
    tester,
  ) async {
    final c = await _render(tester, unavailable: true);
    expect(find.text('確認產生'), findsNothing);
    expect(c.calls, ['_codeaw/companion/art/review']);
  });

  testWidgets(
    'nonpersistent performance plays in order and restores live state, respecting reduced motion',
    (tester) async {
      final client = _Client();
      final controller = SessionController(client, _home);
      addTearDown(() {
        controller.dispose();
        client.dispose();
      });
      Future<void> mount(bool reduced) => tester.pumpWidget(
        MaterialApp(
          home: MediaQuery(
            data: MediaQueryData(disableAnimations: reduced),
            child: Scaffold(
              body: PetPerformance(
                cues: controller.motions,
                mood: PetMood.review,
                petId: null,
                size: 52,
              ),
            ),
          ),
        ),
      );
      Future<void> play(List<String> actions, {String session = _home}) async {
        controller.onMessage(
          SessionMessage('_codeaw/companion/play', {
            'sessionId': session,
            'actions': actions,
          }),
        );
        await tester.pump();
        await tester.pump();
      }

      PetSprite pet() => tester.widget<PetSprite>(find.byType(PetSprite));
      await mount(false);
      await play(['waving'], session: 'companion:other');
      await play(['invalid']);
      expect(pet().performing, isFalse);
      await play(['waving', 'spin', 'jumping']);
      expect(pet().mood, PetMood.waving);
      await tester.pump(const Duration(milliseconds: 501));
      expect(pet().animate, isFalse);
      await tester.pump(const Duration(milliseconds: 1));
      await tester.pump(const Duration(milliseconds: 1001));
      expect(pet().mood, PetMood.jumping);
      await tester.pumpAndSettle();
      expect(pet().mood, PetMood.review);
      expect(pet().performing, isFalse);
      await mount(true);
      await play(['waving']);
      expect(pet().performing, isFalse);
      expect(controller.timeline.items, isEmpty);
      expect(client.charges, isEmpty);
      expect(client.saves, isEmpty);
    },
  );
}
