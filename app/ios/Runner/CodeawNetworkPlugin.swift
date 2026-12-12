import Flutter
import Network

/// Tells Dart (lib/data/data_saver.dart) whether the phone uses a mobile network (cellular or a
/// Personal Hotspot), so data saving can follow it. Sends the answer when Dart starts listening
/// and after each change; nothing while there is no usable path, so a moment between networks
/// does not count.
final class CodeawNetworkPlugin: NSObject, FlutterStreamHandler {
  private var monitor: NWPathMonitor?
  private var sink: FlutterEventSink?
  private var last: Bool?

  static func register(with registrar: FlutterPluginRegistrar) {
    FlutterEventChannel(name: "codeaw/network", binaryMessenger: registrar.messenger())
      .setStreamHandler(CodeawNetworkPlugin())
  }

  func onListen(withArguments arguments: Any?, eventSink events: @escaping FlutterEventSink) -> FlutterError? {
    stop()
    sink = events
    let monitor = NWPathMonitor()
    // Delivered on the main queue, where the event sink must be used.
    monitor.pathUpdateHandler = { [weak self, weak monitor] path in
      guard let self, let monitor, self.monitor === monitor, path.status == .satisfied else { return }
      // A VPN such as Tailscale is expensive when the interface under it is.
      self.emit(path.isExpensive || path.usesInterfaceType(.cellular))
    }
    self.monitor = monitor
    monitor.start(queue: .main)
    return nil
  }

  func onCancel(withArguments arguments: Any?) -> FlutterError? {
    stop()
    return nil
  }

  private func stop() {
    monitor?.cancel()
    monitor = nil
    sink = nil
    last = nil
  }

  private func emit(_ mobile: Bool) {
    guard let sink, mobile != last else { return }
    last = mobile
    sink(mobile)
  }
}
