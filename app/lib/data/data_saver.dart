import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

/// When the app saves data: smaller history pages, and images and large tool output loaded on request.
enum DataSaverMode {
  off('false'),
  on('true'),

  /// Only while the phone uses a mobile network (see [MobileNetworkMonitor]).
  mobile('mobile');

  const DataSaverMode(this.stored);

  /// The earlier on/off switch stored 'true'/'false' under the same key; those still read the same.
  final String stored;

  static DataSaverMode fromStored(String? value) =>
      values.where((mode) => mode.stored == value).firstOrNull ?? off;
}

/// Whether the phone uses a mobile network: cellular, or a metered one such as Wi-Fi from a
/// phone hotspot. Native code on Android and iOS sends the answer when watching starts and
/// again each time it changes; nothing is sent while there is no network at all.
class MobileNetworkMonitor {
  const MobileNetworkMonitor();

  static const _channel = EventChannel('codeaw/network');

  bool get supported =>
      !kIsWeb &&
      (defaultTargetPlatform == TargetPlatform.android ||
          defaultTargetPlatform == TargetPlatform.iOS);

  Stream<bool> watch() =>
      _channel.receiveBroadcastStream().map((mobile) => mobile == true);
}
