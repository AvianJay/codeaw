import 'dart:async';

import 'package:codeaw/app_state.dart';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/data_saver.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/ui/settings/settings_page.dart';
import 'package:flutter/material.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';

final _host = HostConfig(
  name: 'Test PC',
  urls: ['ws://127.0.0.1:7860/acp'],
  token: 'test-token',
  deviceId: 'dev-1',
  deviceName: 'Phone',
);

class _FakeNetwork implements MobileNetworkMonitor {
  _FakeNetwork({this.supported = true});

  @override
  final bool supported;
  final _changes = StreamController<bool>.broadcast();
  bool get watched => _changes.hasListener;
  void report(bool mobile) => _changes.add(mobile);

  @override
  Stream<bool> watch() => _changes.stream;
}

class _Client extends BridgeClient {
  _Client() : super(_host) {
    status = ConnStatus.online;
  }

  @override
  void start() {}

  @override
  Future<dynamic> request(String method, [Map<String, dynamic>? params]) async => {};
}

class _Store extends HostStore {
  @override
  Future<HostLibrary> load() async => HostLibrary(hosts: [_host]);

  @override
  Future<void> save(HostLibrary library) async {}
}

void main() {
  setUp(() => FlutterSecureStorage.setMockInitialValues({}));

  test('the earlier on/off switch reads as the same mode', () async {
    for (final (stored, mode) in [
      (null, DataSaverMode.off),
      ('false', DataSaverMode.off),
      ('true', DataSaverMode.on),
      ('mobile', DataSaverMode.mobile),
      ('unknown', DataSaverMode.off),
    ]) {
      FlutterSecureStorage.setMockInitialValues({'codeaw.dataSaver': ?stored});
      expect(await HostStore().loadDataSaver(), mode, reason: '$stored');
    }
    final store = HostStore();
    await store.saveDataSaver(DataSaverMode.mobile);
    expect(await const FlutterSecureStorage().read(key: 'codeaw.dataSaver'), 'mobile');
    expect(await store.loadDataSaver(), DataSaverMode.mobile);
  });

  test('mobile mode saves data only while the phone is on a mobile network', () async {
    FlutterSecureStorage.setMockInitialValues({'codeaw.dataSaver': 'mobile'});
    final network = _FakeNetwork();
    final state = AppState(HostStore(), openSession: (_) {}, network: network);
    var notified = 0;
    state.addListener(() => notified++);
    await state.load();
    expect(state.dataSaverMode, DataSaverMode.mobile);
    expect(network.watched, isTrue);
    expect(state.onMobileNetwork, isNull);
    expect(state.dataSaver, isFalse);

    notified = 0;
    network.report(true);
    await Future<void>.delayed(Duration.zero);
    expect(state.dataSaver, isTrue);
    expect(notified, 1);

    network.report(true);
    await Future<void>.delayed(Duration.zero);
    expect(notified, 1, reason: 'the same answer again changes nothing');

    network.report(false);
    await Future<void>.delayed(Duration.zero);
    expect(state.dataSaver, isFalse);
    expect(notified, 2);

    await state.setDataSaverMode(DataSaverMode.on);
    expect(network.watched, isFalse);
    expect(state.onMobileNetwork, isNull);
    expect(state.dataSaver, isTrue);

    await state.setDataSaverMode(DataSaverMode.mobile);
    expect(network.watched, isTrue);
    network.report(true);
    await Future<void>.delayed(Duration.zero);
    expect(state.dataSaver, isTrue);

    state.dispose();
    expect(network.watched, isFalse);
  });

  test('mobile mode does not watch where the platform cannot tell', () async {
    FlutterSecureStorage.setMockInitialValues({'codeaw.dataSaver': 'mobile'});
    final network = _FakeNetwork(supported: false);
    final state = AppState(HostStore(), openSession: (_) {}, network: network);
    await state.load();
    expect(network.watched, isFalse);
    expect(state.dataSaver, isFalse);
    state.dispose();
  });

  testWidgets('settings pick mobile-only data saving and show what the network is', (tester) async {
    final client = _Client();
    final network = _FakeNetwork();
    final state = AppState(
      _Store(),
      openSession: (_) {},
      createClient: (_) => client,
      network: network,
    );
    await state.setHost(_host);
    state.loaded = true;
    var disposed = false;
    addTearDown(() {
      if (!disposed) state.dispose();
    });

    await tester.pumpWidget(
      AppScope(state: state, child: const MaterialApp(home: SettingsPage())),
    );
    await tester.pumpAndSettle();

    final tile = find.byKey(const ValueKey('settings-data-saver'));
    expect(find.descendant(of: tile, matching: find.text('關閉')), findsOneWidget);
    await tester.tap(find.descendant(of: tile, matching: find.byType(DropdownButton<DataSaverMode>)));
    await tester.pumpAndSettle();
    await tester.tap(find.text('僅限行動網路').last);
    await tester.pumpAndSettle();

    expect(state.dataSaverMode, DataSaverMode.mobile);
    expect(await const FlutterSecureStorage().read(key: 'codeaw.dataSaver'), 'mobile');
    expect(network.watched, isTrue);
    expect(find.text('正在偵測網路'), findsOneWidget);

    network.report(true);
    await tester.pumpAndSettle();
    expect(find.text('使用行動網路中，已開啟'), findsOneWidget);
    expect(find.byIcon(Icons.data_saver_on_rounded), findsOneWidget);

    network.report(false);
    await tester.pumpAndSettle();
    expect(find.text('未使用行動網路，已暫停'), findsOneWidget);
    expect(find.byIcon(Icons.data_saver_off_rounded), findsOneWidget);

    await tester.pumpWidget(const SizedBox.shrink());
    disposed = true;
    state.dispose();
  });
}
