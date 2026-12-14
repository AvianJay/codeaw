import 'dart:async';

import 'package:flutter/material.dart';

import '../common/widgets.dart';

typedef _Json = Map<String, dynamic>;

/// No filenames or paths supplied by an agent are authorization. The Bridge
/// resolves the original Run card and returns a one-use offer for this client.
class RunArtifacts extends StatefulWidget {
  const RunArtifacts({
    super.key,
    required this.runId,
    required this.sessionId,
    required this.files,
    required this.request,
  });
  final String runId;
  final String sessionId;
  final List<Map<String, dynamic>> files;
  final Future<dynamic> Function(String, Map<String, dynamic>) request;
  @override
  State<RunArtifacts> createState() => _RunArtifactsState();
}

class _RunArtifactsState extends State<RunArtifacts> {
  List<_Json>? _shares;
  bool _busy = false;
  bool _selected = false;
  bool _error = false;
  Timer? _recheck;
  int _revision = 0;
  @override
  void dispose() {
    _recheck?.cancel();
    super.dispose();
  }

  _Json get _ref => {'sessionId': widget.sessionId, 'runId': widget.runId};
  Future<_Json> _call(String name, _Json params) async =>
      await widget.request('_codeaw/artifacts/$name', params) as _Json;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    final revision = ++_revision;
    _recheck?.cancel();
    final recovering = _shares?.any((s) => s['state'] != 'shared') == true;
    try {
      final data = await _call('list', _ref);
      final shares = (data['shares'] as List).cast<_Json>();
      if (mounted && revision == _revision) {
        setState(() {
          if (recovering) _error = false;
          _selected = data['selected'] == true;
          _shares = shares;
        });
        if (shares.any((s) => s['state'] != 'shared')) {
          _recheck = Timer(const Duration(seconds: 5), _load);
        }
      }
    } on Object {
      if (mounted && revision == _revision && _shares != null) {
        setState(() {
          _shares = [];
          _error = true;
        });
      }
    }
  }

  Future<void> _perform(Future<void> Function() operation) async {
    if (_busy) return;
    ++_revision;
    _recheck?.cancel();
    setState(() {
      _busy = true;
      _error = false;
    });
    try {
      await operation();
    } on Object {
      if (mounted) setState(() => _error = true);
    } finally {
      if (mounted) await _load();
      if (mounted) setState(() => _busy = false);
    }
  }

  String _expiry(_Json info) => DateTime.fromMillisecondsSinceEpoch(
    info['expiresAt'] as int,
  ).toLocal().toString().substring(0, 16);

  Future<void> _publish(int index) => _perform(() async {
    final offer = await _call('prepare', {..._ref, 'index': index});
    if (!mounted) return;
    final approved = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('分享給配對的 Tako 裝置？'),
        scrollable: true,
        content: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              offer['name'] as String,
              style: Theme.of(context).textTheme.titleMedium,
            ),
            Text(formatBytes(offer['size'])),
            const SizedBox(height: 8),
            Text('Den：${offer["server"]}'),
            Text('配對：${offer["deviceId"]}'),
            Text('收件授權：${offer["grantId"]}'),
            Text('有效至 ${_expiry(offer)}'),
            const SizedBox(height: 8),
            SelectableText(
              'SHA-256：${offer["sha256"]}',
              style: Theme.of(context).textTheme.bodySmall,
            ),
            const SizedBox(height: 12),
            const Text(
              '先送檔名、大小和指紋，手機要求下載時才透過 Den 傳送此版本。Den 管理者可讀取內容，含圖片定位等中繼資料。撤銷無法收回已下載的副本。',
            ),
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('分享這個檔案'),
          ),
        ],
      ),
    );
    if (!mounted || approved != true) return;
    final result = await _call('publish', {'offerId': offer['offerId']});
    if (result['ok'] != true || result['artifactId'] != offer['artifactId']) {
      throw const FormatException();
    }
  });

  @override
  Widget build(BuildContext context) {
    final shares = _shares;
    if (shares == null) return const SizedBox.shrink();
    return ExpansionTile(
      leading: const Icon(Icons.devices_outlined),
      title: const Text('分享產出到 Tako'),
      subtitle: Text(
        shares.isEmpty ? '只傳你選擇的檔案，單檔最多 8 MiB' : '已選擇 ${shares.length} 個檔案',
      ),
      children: [
        if (_busy) const LinearProgressIndicator(),
        if (_error)
          const Padding(
            padding: EdgeInsets.all(12),
            child: Text('未確認成功。請檢查 Run 是否已分享、檔案是否變更，以及 Den 授權。待撤回的項目可重試撤銷。'),
          ),
        for (final entry in shares)
          ListTile(
            title: Text(entry['name'] as String),
            subtitle: Text(switch (entry['state']) {
              'shared' => '分享至 ${_expiry(entry)}',
              'withdrawing' => '本機已停送，電腦會自動重試撤回',
              _ => '等待電腦自動核對此版本；不想繼續可撤銷',
            }),
            trailing: TextButton(
              onPressed: _busy
                  ? null
                  : () => _perform(() async {
                      final result = await _call('revoke', {
                        'artifactId': entry['artifactId'],
                      });
                      if (result['ok'] != true) throw const FormatException();
                    }),
              child: const Text('撤銷'),
            ),
          ),
        if (!_selected)
          const Padding(
            padding: EdgeInsets.all(12),
            child: Text(
              '尚未分享這個 Run。請先在配對電腦用 codeaw-bridge den share 選擇此 Run，再重新開啟。',
            ),
          ),
        if (_selected)
          for (final (index, file) in widget.files.indexed)
            ListTile(
              title: Text(file['name'] as String),
              subtitle: Text(formatBytes(file['size'])),
              trailing: const Icon(Icons.ios_share),
              enabled: !_busy,
              onTap: () => _publish(index),
            ),
      ],
    );
  }
}
