import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';
import 'package:mobile_scanner/mobile_scanner.dart';

import '../../app_state.dart';
import '../../data/host.dart';
import '../common/adaptive.dart';
import '../common/app_theme.dart';

bool get _desktop => !kIsWeb && const {
  TargetPlatform.windows, TargetPlatform.linux, TargetPlatform.macOS,
}.contains(defaultTargetPlatform);

class PairPage extends StatefulWidget {
  const PairPage({super.key, this.autoPair = false});
  final bool autoPair;

  @override
  State<PairPage> createState() => _PairPageState();
}

class _PairPageState extends State<PairPage> {
  final _url = TextEditingController();
  final _code = TextEditingController();
  final _codeFocus = FocusNode();
  final _name = TextEditingController(
    text: kIsWeb
        ? '瀏覽器'
        : _desktop
        ? '桌面 App'
        : defaultTargetPlatform == TargetPlatform.iOS
        ? 'iPhone / iPad'
        : 'Android 手機',
  );
  bool _busy = false;
  String? _error;

  bool get _secureBrowser => !kIsWeb || Uri.base.scheme == 'https' || const ['localhost', '127.0.0.1', '::1'].contains(Uri.base.host);

  @override
  void initState() {
    super.initState();
    if (kIsWeb) _url.text = bridgeWebSocketUrl(Uri.base.origin);
  }

  @override
  void dispose() {
    _url.dispose();
    _code.dispose();
    _codeFocus.dispose();
    _name.dispose();
    super.dispose();
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = AppScope.read(context);
    final link = state.pendingPairing;
    if (link != null) {
      state.pendingPairing = null;
      _fill(link);
      if (widget.autoPair) {
        _name.text = '桌面 App';
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted) _pair();
        });
      }
    }
  }

  void _fill(PairingLink link) {
    // The web app is hosted by this bridge. Stay on its origin when scanning
    // a native QR containing Tailscale IP URLs (avoids CORS and mixed content).
    final urls = kIsWeb ? [bridgeWebSocketUrl(Uri.base.origin)] : link.urls;
    _url.text = urls.first;
    _code.text = link.code;
    _pending = PairingLink(urls, link.code, link.hostName, openSession: link.openSession, bootstrap: link.bootstrap);
  }

  PairingLink? _pending;

  void _useTermux() {
    setState(() {
      // Never send another host's QR bootstrap or code to the local listener.
      _pending = null;
      _error = null;
      _code.clear();
      _url.text = 'ws://127.0.0.1:7860/acp';
    });
    _codeFocus.requestFocus();
  }

  Future<void> _scan() async {
    final raw = await Navigator.of(context).push<String>(MaterialPageRoute(builder: (_) => const _ScanPage()));
    if (raw == null || !mounted) return;
    final link = PairingLink.parse(raw);
    if (link == null) {
      setState(() => _error = '這不是 codeaw 的配對 QR code');
      return;
    }
    setState(() => _fill(link));
    await _pair();
  }

  Future<void> _pair() async {
    if (_busy || !_secureBrowser) return;
    final url = _url.text.trim();
    final code = _code.text.trim();
    if (url.isEmpty || code.isEmpty) {
      setState(() => _error = '請填入 bridge 網址與配對碼');
      return;
    }
    String withPath;
    try {
      withPath = bridgeWebSocketUrl(url, secure: kIsWeb && Uri.base.scheme == 'https');
      if (kIsWeb && HostConfig.httpBase(withPath).origin != Uri.base.origin) {
        throw PairingException('請在要配對的 bridge 網址開啟網頁，再輸入配對碼');
      }
    } on PairingException catch (e) {
      setState(() => _error = e.message);
      return;
    }
    final pending = _pending;
    final link = PairingLink([withPath, if (pending != null) ...pending.urls.where((u) => u != withPath)], code, pending?.hostName,
        bootstrap: pending?.bootstrap);
    setState(() {
      _busy = true;
      _error = null;
    });
    final state = AppScope.read(context);
    final router = GoRouter.of(context);
    try {
      HostConfig? existing;
      if (widget.autoPair) {
        for (final saved in state.hosts) {
          if (saved.urls.any((url) => HostConfig.httpBase(url).origin == HostConfig.httpBase(withPath).origin)) {
            existing = saved;
            break;
          }
        }
      }
      final host = await pairWithBridge(link, _name.text.trim().isEmpty ? 'codeaw 裝置' : _name.text.trim(), existingHost: existing);
      await state.setHost(host);
      await state.notifier.requestPermission();
      final session = widget.autoPair ? pending?.openSession : null;
      router.go(session != null && session.isNotEmpty ? state.routeForSession(session) : '/');
    } catch (e) {
      if (mounted) setState(() => _error = '$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final android = !kIsWeb && defaultTargetPlatform == TargetPlatform.android;
    final paired = AppScope.of(context).paired;
    return Scaffold(
      appBar: AppBar(
        title: const Text('配對電腦'),
        automaticallyImplyLeading: paired,
        actions: [
          ListenableBuilder(
            listenable: AppScope.read(context).updater,
            builder: (context, _) => IconButton(
              tooltip: 'App 更新',
              onPressed: () => context.push('/updates'),
              icon: Badge(
                isLabelVisible: AppScope.read(context).updater.updateAvailable,
                child: const Icon(Icons.system_update_rounded),
              ),
            ),
          ),
        ],
      ),
      body: ContentScrollFrame(maxWidth: 560, padding: const EdgeInsets.all(20), builder: (context, padding) => ListView(
        padding: padding,
        children: [
          Text(android ? '在電腦或本機 Termux 執行' : '在電腦上執行', style: Theme.of(context).textTheme.titleMedium),
          const SizedBox(height: 8),
          Container(
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(color: scheme.surfaceContainerHighest, borderRadius: BorderRadius.circular(CodeawRadii.md)),
            child: const SelectableText('codeaw-bridge pair', style: TextStyle(fontFamily: 'monospace')),
          ),
          const SizedBox(height: 8),
          Text(
            android
                ? '連電腦時，請開啟 Tailscale 並掃描 QR code。連本機 Termux 時，請先執行 codeaw-bridge start，再輸入配對碼，不需 VPN。'
                : _desktop
                ? '輸入 bridge 網址與配對碼，或從本機系統匣選擇「開啟 App」。'
                : kIsWeb
                ? '這台裝置需先連上 Tailscale，再輸入電腦上的配對碼或掃描 QR code。'
                : '手機需先開啟 Tailscale，再掃描終端機上的 QR code。',
            style: TextStyle(color: scheme.outline),
          ),
          if (!_secureBrowser)
            Padding(
              padding: const EdgeInsets.only(top: 12),
              child: Text('請在電腦執行 tailscale serve --bg 7860，再用顯示的 HTTPS 網址開啟。瀏覽器需要 HTTPS 才能儲存配對及使用相機。', style: TextStyle(color: scheme.error)),
            ),
          const SizedBox(height: 20),
          if (!_desktop) ...[
            FilledButton.icon(
              onPressed: _busy || !_secureBrowser ? null : _scan,
              icon: const Icon(Icons.qr_code_scanner_rounded),
              label: const Text('掃描 QR code'),
              style: FilledButton.styleFrom(minimumSize: const Size.fromHeight(52)),
            ),
            if (android)
              TextButton.icon(
                onPressed: _busy ? null : _useTermux,
                icon: const Icon(Icons.phone_android_rounded),
                label: const Text('使用本機 Termux'),
              ),
            const SizedBox(height: 28),
            Row(children: [
              const Expanded(child: Divider()),
              Padding(padding: const EdgeInsets.symmetric(horizontal: 12), child: Text('或手動輸入', style: TextStyle(color: scheme.outline))),
              const Expanded(child: Divider()),
            ]),
            const SizedBox(height: 16),
          ],
          TextField(
            controller: _url,
            keyboardType: TextInputType.url,
            autocorrect: false,
            decoration: const InputDecoration(labelText: 'Bridge 網址', hintText: 'ws://100.x.y.z:7860/acp'),
          ),
          const SizedBox(height: 12),
          TextField(
            controller: _code,
            focusNode: _codeFocus,
            textCapitalization: TextCapitalization.characters,
            autocorrect: false,
            decoration: const InputDecoration(labelText: '配對碼', hintText: 'XXXX-XXXX'),
          ),
          const SizedBox(height: 12),
          TextField(
            controller: _name,
            decoration: const InputDecoration(labelText: '這台裝置的名稱'),
          ),
          const SizedBox(height: 16),
          if (_error != null)
            Padding(
              padding: const EdgeInsets.only(bottom: 12),
              child: Text(_error!, style: TextStyle(color: scheme.error)),
            ),
          OutlinedButton(
            onPressed: _busy || !_secureBrowser ? null : _pair,
            style: OutlinedButton.styleFrom(minimumSize: const Size.fromHeight(48)),
            child: _busy ? const SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2)) : const Text('配對'),
          ),
        ],
      )),
    );
  }
}

class _ScanPage extends StatefulWidget {
  const _ScanPage();

  @override
  State<_ScanPage> createState() => _ScanPageState();
}

class _ScanPageState extends State<_ScanPage> {
  bool _done = false;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('掃描配對 QR code')),
      body: MobileScanner(
        onDetect: (capture) {
          if (_done) return;
          for (final b in capture.barcodes) {
            final v = b.rawValue;
            if (v != null && v.startsWith('codeaw://')) {
              _done = true;
              Navigator.of(context).pop(v);
              return;
            }
          }
        },
      ),
    );
  }
}
