import 'package:file_selector/file_selector.dart';
import 'package:flutter/material.dart';

import '../../data/subbridges.dart';
import '../../data/secure_transport.dart';
import '../common/adaptive.dart';

class SubbridgeSshPage extends StatefulWidget {
  const SubbridgeSshPage({super.key, required this.manager, this.peer});
  final SubbridgeController manager;
  final Subbridge? peer;

  @override
  State<SubbridgeSshPage> createState() => _SubbridgeSshPageState();
}

class _SubbridgeSshPageState extends State<SubbridgeSshPage> {
  static const _actions = {
    'probe': '檢查系統與現有安裝',
    'install': '安裝或連結 Bridge',
    'start': '啟動',
    'stop': '停止',
    'restart': '重新啟動',
    'upgrade': '升級',
    'logs': '查看日誌',
    'remove': '解除安裝',
  };
  final _host = TextEditingController();
  final _port = TextEditingController();
  final _user = TextEditingController();
  final _url = TextEditingController();
  final _secret = TextEditingController();
  String _action = 'probe';
  String? _fingerprint, _error, _output, _bridgeId;
  bool _confirmed = false, _busy = false, _useKey = false;
  bool _devices = false, _delegate = false;
  XFile? _file;

  @override
  void initState() {
    super.initState();
    final peer = widget.peer;
    final saved = peer?.ssh;
    _host.text = saved?['host'] as String? ?? '';
    _port.text = '${saved?['port'] ?? 22}';
    _user.text = saved?['username'] as String? ?? '';
    _bridgeId = peer?.bridgeId;
    _url.text = peer?.urls.firstOrNull ?? '';
    _devices = peer?.scopes.contains('devices') ?? false;
    _delegate = peer?.scopes.contains('delegate') ?? false;
  }

  @override
  void dispose() {
    for (final c in [_host, _port, _user, _url, _secret]) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _selectKey() async {
    try {
      final selected = await openFile();
      if (mounted && selected != null) setState(() => _file = selected);
    } catch (_) {
      if (mounted) setState(() => _error = '無法選取 SSH 私鑰');
    }
  }

  bool get _provision => _action == 'install' || _action == 'upgrade';
  String get _address =>
      '${_user.text.trim()}@${_host.text.trim()}:${_port.text.trim()}';

  Future<void> _run() async {
    if (_busy) return;
    final checking = _fingerprint == null;
    final port = int.tryParse(_port.text.trim()) ?? 0;
    final url = _url.text.trim();
    if (_host.text.trim().isEmpty ||
        _user.text.trim().isEmpty ||
        port < 1 ||
        port > 65535) {
      setState(() => _error = '請輸入主機、SSH 連接埠與使用者名稱');
      return;
    }
    if (!checking) {
      if (!_confirmed || (_useKey ? _file == null : _secret.text.isEmpty)) {
        setState(() => _error = '請先核對指紋並提供登入憑證');
        return;
      }
      if (_provision && url.isNotEmpty && !bridgeTransportCandidate(url)) {
        setState(() => _error = '請輸入支援安全連線的完整 Bridge 網址');
        return;
      }
      if (const [
        'remove',
        'stop',
        'restart',
        'upgrade',
        'install',
      ].contains(_action)) {
        final ok = await showDialog<bool>(
          context: context,
          builder: (context) => AlertDialog(
            title: Text('${_actions[_action]}？'),
            content: Text(
              '$_address\n${_provision ? '將更新安裝與雙向信任設定。' : ''}'
              '停止、升級或移除 Bridge 會中斷在該電腦上執行的工作與終端機。',
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(context),
                child: const Text('取消'),
              ),
              FilledButton(
                onPressed: () => Navigator.pop(context, true),
                child: const Text('確定'),
              ),
            ],
          ),
        );
        if (!mounted || ok != true) return;
      }
    }
    setState(() {
      _busy = true;
      _error = _output = null;
    });
    try {
      final body = <String, dynamic>{
        'host': _host.text.trim(),
        'port': port,
        'username': _user.text.trim(),
        'bridgeId': ?_bridgeId,
        'action': checking ? 'fingerprint' : _action,
      };
      if (!checking) {
        body['fingerprint'] = _fingerprint;
        if (_useKey) {
          final key = _file!;
          if (await key.length() > 32768) {
            throw SubbridgeException('SSH 私鑰檔案過大');
          }
          final text = await key.readAsString();
          if (!text.startsWith('-----BEGIN ') ||
              !text.contains('PRIVATE KEY-----')) {
            throw SubbridgeException('請選擇 OpenSSH 或 PEM 私鑰');
          }
          body['privateKey'] = text;
          if (_secret.text.isNotEmpty) body['passphrase'] = _secret.text;
        } else {
          body['password'] = _secret.text;
        }
        if (!mounted) return;
        _secret.clear();
        _file = null;
        if (_provision) {
          if (url.isNotEmpty) body['bridgeUrl'] = url;
          body['scopes'] = [if (_devices) 'devices', if (_delegate) 'delegate'];
        }
      }
      final result = await widget.manager.ssh(body);
      if (!mounted) return;
      if (checking) {
        final received = result['fingerprint'] as String;
        final pinned = widget.peer?.ssh?['fingerprint'];
        if (!RegExp(r'^SHA256:[A-Za-z0-9+/]{43}$').hasMatch(received) ||
            (pinned != null && pinned != received)) {
          throw SubbridgeException('SSH 主機指紋不符，已中止。請向管理員核對。');
        }
        _fingerprint = received;
      } else {
        final output = result['output'] as String?;
        if (result['reachable'] == false) {
          _error = '遠端已接受服務指令，但尚未通過 Bridge 連線驗證。請檢查網路、位址與服務日誌，再重新整理。';
          _output = output;
        } else if (result['reachable'] == true) {
          _output = '已完成，Bridge 連線驗證成功。${output?.isNotEmpty == true ? '\n$output' : ''}';
        } else {
          _output = output == null || output.isEmpty ? '已完成' : output;
        }
        _bridgeId = result['bridgeId'] as String? ?? _bridgeId;
        if (_provision && _bridgeId != null) {
          await widget.manager.restore(_bridgeId!);
        } else if (_action != 'probe' && _action != 'logs') {
          await widget.manager.refresh();
        }
      }
    } catch (e) {
      _error = e is SubbridgeException ? e.message : '無法完成，請確認登入資料和網路連線';
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(title: const Text('SSH 維護')),
      body: ContentFrame(
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: [
            Text(
              '管理電腦：${widget.manager.client.host.name}',
              style: theme.textTheme.titleMedium,
            ),
            if (_fingerprint == null) ...[
              const SizedBox(height: 12),
              _field('Linux 主機名稱或 IP', _host),
              _field('SSH 連接埠', _port),
              _field('使用者名稱', _user),
              FilledButton(
                onPressed: _busy ? null : _run,
                child: const Text('取得 SSH 主機指紋'),
              ),
            ] else ...[
              Text(_address),
              const Divider(),
              SelectableText(_fingerprint!),
              CheckboxListTile(
                contentPadding: EdgeInsets.zero,
                title: const Text('我已透過可信管道核對此主機指紋'),
                subtitle: const Text('請與遠端主機的管理員或主控台確認，不要只依賴這次連線。'),
                value: _confirmed,
                onChanged: _busy
                    ? null
                    : (v) => setState(() {
                        _confirmed = v!;
                        _file = null;
                        _secret.clear();
                      }),
              ),
              if (_confirmed) ...[
                DropdownButtonFormField<String>(
                  initialValue: _action,
                  decoration: const InputDecoration(labelText: '操作'),
                  items: [
                    for (final a in _actions.entries)
                      if (a.key != 'remove' || _bridgeId != null)
                        DropdownMenuItem(value: a.key, child: Text(a.value)),
                  ],
                  onChanged: _busy
                      ? null
                      : (v) => setState(() {
                          _action = v!;
                          _output = _error = null;
                        }),
                ),
                if (_provision) ...[
                  const SizedBox(height: 12),
                  _field('Bridge 網址（留白自動偵測 Tailscale）', _url),
                  CheckboxListTile(
                    contentPadding: EdgeInsets.zero,
                    title: const Text('雙向裝置授權'),
                    subtitle: const Text('雙方所有直接配對的裝置都可存取另一台電腦的檔案、終端機與對話。'),
                    value: _devices,
                    onChanged: _busy
                        ? null
                        : (v) => setState(() => _devices = v!),
                  ),
                  CheckboxListTile(
                    contentPadding: EdgeInsets.zero,
                    title: const Text('雙向代理委派'),
                    subtitle: const Text(
                      '允許雙方代理透過 MCP 建立、追蹤和操作遠端對話。需啟用 mcp.conversations。',
                    ),
                    value: _delegate,
                    onChanged: _busy
                        ? null
                        : (v) => setState(() => _delegate = v!),
                  ),
                ],
                const SizedBox(height: 16),
                SegmentedButton<bool>(
                  segments: const [
                    ButtonSegment(value: false, label: Text('密碼')),
                    ButtonSegment(value: true, label: Text('SSH 私鑰')),
                  ],
                  selected: {_useKey},
                  onSelectionChanged: _busy
                      ? null
                      : (v) => setState(() {
                          _useKey = v.single;
                          _secret.clear();
                          _file = null;
                        }),
                ),
                if (_useKey)
                  TextButton(
                    onPressed: _busy ? null : _selectKey,
                    child: Text(_file == null ? '選擇私鑰檔案' : '已選擇私鑰，點此更換'),
                  ),
                const SizedBox(height: 12),
                _field(
                  _useKey ? '私鑰密語（選填）' : 'SSH 密碼',
                  _secret,
                  sensitive: true,
                ),
                const Text('登入憑證將交由管理電腦執行這次操作，不會儲存。'),
                FilledButton(
                  onPressed: _busy ? null : _run,
                  child: Text('執行：${_actions[_action]}'),
                ),
              ],
            ],
            if (_busy) const LinearProgressIndicator(),
            if (_error != null)
              Text(_error!, style: TextStyle(color: theme.colorScheme.error)),
            if (_output != null) SelectableText(_output!),
            const SizedBox(height: 36),
          ],
        ),
      ),
    );
  }

  Widget _field(
    String label,
    TextEditingController controller, {
    bool sensitive = false,
  }) => Padding(
    padding: const EdgeInsets.only(bottom: 12),
    child: TextField(
      controller: controller,
      enabled: !_busy,
      obscureText: sensitive,
      autofillHints: null,
      enableSuggestions: false,
      enableIMEPersonalizedLearning: false,
      autocorrect: false,
      decoration: InputDecoration(labelText: label),
    ),
  );
}
