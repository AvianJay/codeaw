import Cocoa
import FlutterMacOS

class MainFlutterWindow: NSWindow {
  override func awakeFromNib() {
    let flutterViewController = FlutterViewController()
    let windowFrame = self.frame
    self.contentViewController = flutterViewController
    self.setFrame(windowFrame, display: true)

    RegisterGeneratedPlugins(registry: flutterViewController)
    let desktop = FlutterMethodChannel(name: "tw.codeaw/desktop",
                                       binaryMessenger: flutterViewController.engine.binaryMessenger)
    desktop.setMethodCallHandler { [weak self] call, result in
      guard call.method == "activate" else { result(FlutterMethodNotImplemented); return }
      self?.deminiaturize(nil)
      self?.makeKeyAndOrderFront(nil)
      NSApp.activate(ignoringOtherApps: true)
      result(nil)
    }

    super.awakeFromNib()
  }
}
