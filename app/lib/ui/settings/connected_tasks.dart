import 'dart:async';
import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../usage/run_activity.dart';

/// Reads local owner state over the existing authenticated Codeaw connection.
/// Only the PC can issue new remote authority. Emergency stop only narrows it.
class ConnectedTasks extends StatefulWidget {
  const ConnectedTasks({super.key, required this.request});
  final Future<dynamic> Function(String, Map<String, dynamic>) request;
  @override
  State<ConnectedTasks> createState() => _ConnectedTasksState();
}

class _ConnectedTasksState extends State<ConnectedTasks> {
  Map<String, dynamic>? _data;
  bool _busy = false;
  bool _failed = false;
  Future<void> _load() async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _failed = false;
    });
    try {
      final value = await widget.request('_codeaw/connected/status', {});
      if (mounted) setState(() => _data = value as Map<String, dynamic>);
    } on Object {
      if (mounted) {
        setState(() {
          _data = null;
          _failed = true;
        });
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _stop(String id) async {
    final yes = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('停用 Tako 遠端工作？'),
        content: const Text('停止接收新工作，並要求中止目前的遠端工作。已傳送到模型的請求可能仍會計費。不影響其他本機工作。'),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx),
            child: const Text('返回'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('停用並撤銷'),
          ),
        ],
      ),
    );
    if (!mounted || yes != true || _busy || id != _data?['grantId']) return;
    setState(() => _busy = true);
    try {
      await widget.request('_codeaw/connected/stop', {'grantId': id});
    } on Object {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('未確認 Den 已撤銷，請在 Tako 核對。')),
        );
      }
    } finally {
      if (mounted) {
        setState(() => _busy = false);
        await _load();
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final data = _data;
    final active = data?['active'] == true;
    return Card(
      child: ExpansionTile(
        leading: const Icon(Icons.hub_outlined),
        title: const Text('Tako 遠端工作'),
        subtitle: Text(active ? '${data?['health']} · 由這台電腦執行' : '連線、權限與緊急停止'),
        onExpansionChanged: (open) {
          if (open) unawaited(_load());
        },
        children: [
          if (_busy) const LinearProgressIndicator(),
          ListTile(
            title: Text(
              _failed
                  ? '無法讀取，請確認 Bridge 版本與連線'
                  : active
                  ? '${data?['deviceId']}'
                  : '未啟用遠端執行',
            ),
            subtitle: Text(
              active
                  ? '授權期限：${DateTime.fromMillisecondsSinceEpoch(data!['expiresAt'] as int).toLocal()}\n僅限文字工作。每次最多 3 次模型請求、2 次工具及 5 分鐘。電腦無權替你自動批准。'
                  : '在 Tako → Den → Codeaw 電腦取得授權碼，再在此電腦執行 codeaw-bridge den authorize commands:execute。',
            ),
            trailing: IconButton(
              icon: const Icon(Icons.refresh),
              onPressed: _busy ? null : _load,
            ),
          ),
          if (active) ...[
            if (data?['personal'] != true)
              const ListTile(title: Text('請先啟用夥伴並設定模型，或解除暫停。')),
            for (final item
                in (data?['tasks'] as List? ?? [])
                    .whereType<Map<String, dynamic>>()
                    .toList()
                    .reversed)
              ListTile(
                title: Text(
                  '${item['state']} · ${(item['alias'] as String).substring(0, 8)}',
                ),
                subtitle: const Text('檢視執行紀錄、來源與預算'),
                onTap: () => context.push(
                  runRoute(session: item['sessionId'], run: item['runId']),
                ),
                trailing: ifActive(item),
              ),
            TextButton.icon(
              onPressed: _busy ? null : () => _stop(data!['grantId'] as String),
              icon: const Icon(Icons.stop_circle_outlined),
              label: const Text('緊急停止並撤銷此授權'),
            ),
          ],
        ],
      ),
    );
  }

  Widget? ifActive(Map<String, dynamic> task) {
    if (!const {'running', 'waiting', 'queued'}.contains(task['state'])) {
      return null;
    }
    return IconButton(
      tooltip: '要求停止',
      icon: const Icon(Icons.stop),
      onPressed: _busy
          ? null
          : () async {
              try {
                await widget.request('_codeaw/runs/cancel', {
                  'runId': task['runId'],
                  'sessionId': task['sessionId'],
                });
              } on Object {
                if (mounted) {
                  ScaffoldMessenger.of(context).showSnackBar(
                    const SnackBar(content: Text('未能確認停止，請重新整理。')),
                  );
                }
              }
              if (mounted) await _load();
            },
    );
  }
}
