import 'package:codeaw/ui/usage/run_artifacts.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets(
    'local app reviews one concrete offer, cancels, publishes, and withdraws',
    (tester) async {
      final invocations = <String>[];
      final records = <Map<String, dynamic>>[];
      final offer = <String, dynamic>{
        'name': 'report.md',
        'size': 1024,
        'server': 'https://example.com',
        'deviceId': 'test-device',
        'grantId': 'recipient',
        'artifactId': 'file-1',
        'offerId': 'nonce',
        'sha256': 'd' * 64,
        'expiresAt': DateTime.now().millisecondsSinceEpoch + 60000,
      };
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: ListView(
              children: [
                RunArtifacts(
                  runId: 'run',
                  sessionId: 'session',
                  files: const [
                    {
                      'name': 'report.md',
                      'size': 1024,
                      'path': '/not/transmitted',
                    },
                  ],
                  request: (method, params) async {
                    expect(params.containsKey('path'), isFalse);
                    invocations.add(method.split('/').last);
                    switch (invocations.last) {
                      case 'list':
                        return <String, dynamic>{
                          'selected': true,
                          'shares': records.toList(),
                        };
                      case 'prepare':
                        expect(params, {
                          'sessionId': 'session',
                          'runId': 'run',
                          'index': 0,
                        });
                        return offer;
                      case 'publish':
                        expect(params, {'offerId': 'nonce'});
                        records.add({...offer, 'state': 'shared'});
                        return <String, dynamic>{
                          'ok': true,
                          'artifactId': 'file-1',
                        };
                      case 'revoke':
                        expect(params, {'artifactId': 'file-1'});
                        records.clear();
                        return <String, dynamic>{'ok': true};
                      default:
                        throw StateError(method);
                    }
                  },
                ),
              ],
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(invocations, ['list']);
      Future<void> tap(String label) async {
        await tester.ensureVisible(find.text(label));
        await tester.tap(find.text(label));
        if (label == 'report.md') {
          // The ongoing operation indicator behind the modal won't settle.
          await tester.pump();
          await tester.pump(const Duration(milliseconds: 500));
        } else {
          await tester.pumpAndSettle();
        }
      }

      await tap('分享產出到 Tako');
      await tap('report.md');
      expect(find.textContaining('https://example.com'), findsOneWidget);
      expect(find.textContaining('recipient'), findsOneWidget);
      expect(find.textContaining('/not/transmitted'), findsNothing);
      await tap('取消');
      expect(invocations, isNot(contains('publish')));
      await tap('report.md');
      await tap('分享這個檔案');
      expect(records, hasLength(1));
      await tap('撤銷');
      expect(records, isEmpty);
      expect(invocations.where((item) => item == 'publish').length, 1);
    },
  );
  testWidgets('pending shares refresh when Bridge reconciles an ACK', (
    tester,
  ) async {
    var state = 'pending';
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: RunArtifacts(
            runId: 'run',
            sessionId: 'session',
            files: const [],
            request: (method, params) async => <String, dynamic>{
              'selected': true,
              'shares': [
                <String, dynamic>{
                  'state': state,
                  'name': 'approved.txt',
                  'expiresAt': 1800000000000,
                },
              ],
            },
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('分享產出到 Tako'));
    await tester.pumpAndSettle();
    expect(find.textContaining('自動核對'), findsOneWidget);
    state = 'shared';
    await tester.pump(const Duration(seconds: 6));
    await tester.pumpAndSettle();
    expect(find.textContaining('分享至'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets(
    'absent service on old Bridge: local activity remains functional',
    (tester) async {
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: RunArtifacts(
              runId: 'r',
              sessionId: 's',
              files: const [],
              request: (m, p) async => throw UnsupportedError('old'),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('分享產出到 Tako'), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );
}
