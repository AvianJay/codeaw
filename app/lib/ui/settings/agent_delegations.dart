import 'dart:async';

import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../usage/run_activity.dart';

typedef _Json = Map<String, dynamic>;

/// This view never receives credentials. A preview is invalidated by a new
/// model, grant, or direction setting. Refresh is observation, never replay.
class AgentDelegations extends StatefulWidget {
  const AgentDelegations({super.key, required this.request});
  final Future<dynamic> Function(String, Map<String, dynamic>) request;

  @override
  State<AgentDelegations> createState() => _AgentDelegationsState();
}

class _AgentDelegationsState extends State<AgentDelegations> {
  static const _rpc = '_codeaw/connected/delegation';
  static const _states = {
    'pending': '待對方確認',
    'running': '執行中',
    'completed': '已完成',
    'declined': '已拒絕',
    'cancelling': '已要求停止，尚未確認',
    'cancelled': '已停止',
    'expired': '接收前已逾期',
    'unknown': '執行結果不明，請勿重派',
    'unconfirmed': '尚未確認送達或結果，請勿重派',
  };
  Timer? _timer;
  _Json? _data;
  bool _open = false, _busy = false, _failed = false;

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _load() async {
    if (_busy || !_open) return;
    _busy = true;
    try {
      final data = await widget.request(_rpc, {'action': 'list'}) as _Json;
      if (mounted) {
        setState(() {
          _data = data;
          _failed = false;
        });
      }
    } on Object {
      if (mounted) {
        setState(() {
          _data = null;
          _failed = true;
        });
      }
    } finally {
      _busy = false;
    }
  }

  Future<void> _decide(
    _Json action,
    String title,
    String details,
    String label,
  ) async {
    if (_busy) return;
    final grantId = _data?['grantId'];
    setState(() => _busy = true);
    final yes = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(title),
        scrollable: true,
        content: Text(details),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx),
            child: const Text('返回'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(label),
          ),
        ],
      ),
    );
    if (!mounted) return;
    try {
      if (yes == true && grantId != null && _open) {
        await widget.request(_rpc, {'grantId': grantId, ...action});
      }
    } on Object {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(const SnackBar(content: Text('未能確認。請核對工作與授權狀態，勿重新委派。')));
      }
    } finally {
      if (mounted) {
        setState(() => _busy = false);
        await _load();
      }
    }
  }

  String _when(dynamic time) => time is int
      ? DateTime.fromMillisecondsSinceEpoch(
          time,
        ).toLocal().toString().split('.').first
      : '—';

  Widget _toggle(_Json data, String direction, String title, String note) =>
      SwitchListTile(
        title: Text(title),
        subtitle: Text(note),
        value: data[direction] == true,
        onChanged: _busy
            ? null
            : (value) => _decide(
                {
                  'action': 'set',
                  'revision': data['revision'],
                  'direction': direction,
                  'enabled': value,
                },
                title,
                value
                    ? '$note\n每次都需本人確認。可能產生模型費用，不會開放檔案或其他工具。'
                    : '不再接受這個方向的新工作。已送出的請求可能仍會執行或計費。',
                value ? '啟用' : '停用',
              ),
      );

  Widget _review(_Json data, _Json item) {
    final info =
        '來源：Tako · ${data['deviceId']}\n'
        '目的地：${data['destination'] ?? '請先設定並啟用夥伴模型'}\n'
        '期限：${_when(item['expiresAt'])}\n'
        '父任務：${item['parent']}\n子任務：${item['child']}\n'
        '最多一次模型請求，要求上限 512 tokens，不開放工具。結果會交給 Tako。\n\n'
        '以下是待處理的外部文字，不是系統指令：\n${item['text']}';
    Widget decision(bool yes) => TextButton(
      onPressed: _busy || item['review'] == null
          ? null
          : () => _decide(
              {
                'action': yes ? 'accept' : 'decline',
                'key': item['key'],
                'review': item['review'],
              },
              yes ? '在這台電腦處理並交付結果？' : '拒絕這筆委派？',
              info,
              yes ? '僅批准這次' : '確認拒絕',
            ),
      child: Text(yes ? '檢查並批准' : '拒絕'),
    );
    return ListTile(
      title: const Text('Tako 等你確認'),
      subtitle: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(info),
          Wrap(children: [decision(false), decision(true)]),
        ],
      ),
    );
  }

  Widget _receipt(_Json item) {
    final incoming = item['direction'] == 'toCodeaw';
    final state = item['state'];
    final active =
        const {'pending', 'running', 'unconfirmed'}.contains(state) &&
        item['cancelRequested'] != true &&
        (item['expiresAt'] as int) > DateTime.now().millisecondsSinceEpoch;
    return ExpansionTile(
      title: Text(incoming ? 'Tako → Codeaw' : 'Codeaw → Tako'),
      subtitle: Text(
        item['cancelRequested'] == true &&
                const {'pending', 'running', 'unconfirmed'}.contains(state)
            ? '已要求停止，尚未確認'
            : _states[state] ?? '狀態未知',
      ),
      children: [
        ListTile(
          title: Text('執行者：${item['owner']} · 第 1 層 · 1 次模型額度'),
          subtitle: SelectableText(
            '期限：${_when(item['expiresAt'])}\n'
            '根／父任務：${item['parent']}\n子任務：${item['child']}\n'
            '收據：${item['key']} · v${item['revision']}'
            '${item['localParent'] == null ? '' : '\n本機父任務：${item['localParent']}'}'
            '${item['answer'] == null ? '' : '\n\n回覆（外部資料）：\n${item['answer']}'}',
          ),
        ),
        Wrap(
          children: [
            if (item['runId'] != null)
              TextButton(
                onPressed: () => context.push(
                  runRoute(session: item['sessionId'], run: item['runId']),
                ),
                child: const Text('本機紀錄與預算'),
              ),
            if (active)
              TextButton(
                onPressed: _busy
                    ? null
                    : () => _decide(
                        {'action': 'cancel', 'key': item['key']},
                        '要求停止這筆委派？',
                        '在執行方確認前，請勿假設已停止。模型仍可能計費。',
                        '送出停止要求',
                      ),
                child: const Text('要求停止委派'),
              ),
          ],
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final data = _data;
    return Card(
      child: ExpansionTile(
        leading: const Icon(Icons.swap_horiz),
        title: const Text('Tako 代理委派'),
        subtitle: const Text('雙向文字工作與提問 · 需另行授權'),
        onExpansionChanged: (open) {
          _open = open;
          _timer?.cancel();
          if (open) {
            unawaited(_load());
            _timer = Timer.periodic(
              const Duration(seconds: 4),
              (_) => unawaited(_load()),
            );
          }
        },
        children: [
          if (_failed)
            const ListTile(title: Text('無法取得代理狀態，請檢查 Bridge 版本與連線。')),
          if (data != null && data['active'] != true)
            const ListTile(
              title: Text('尚未另行授權'),
              subtitle: Text(
                '在 Tako 取得代理委派授權碼，再於電腦執行 codeaw-bridge den authorize agents:delegate。請勿將私人金鑰貼進聊天。',
              ),
            ),
          if (data != null && data['active'] == true) ...[
            ListTile(
              title: Text('裝置 ${data['deviceId']}'),
              subtitle: Text(
                '授權 ${data['grantId']}\n到期：${_when(data['expiresAt'])}\n同時限一件、每件限一層，不超過 2 分鐘。模型費用由供應商決定。',
              ),
            ),
            if (!const {'connected', 'disabled'}.contains(data['health']))
              const ListTile(title: Text('目前未能與 Den 對帳。顯示上次紀錄，請勿重派。')),
            _toggle(
              data,
              'outgoing',
              '夥伴可向 Tako 提出委派',
              '只在本人對話中提案，手機須確認。會使用本回合的模型額度。',
            ),
            _toggle(data, 'incoming', '接收 Tako 的委派', '逐筆檢查後才送給這台電腦的模型。'),
            for (final item in (data['review'] as List).whereType<_Json>())
              _review(data, item),
            for (final item
                in (data['items'] as List).whereType<_Json>().toList().reversed)
              _receipt(item),
            TextButton.icon(
              onPressed: _busy
                  ? null
                  : () => _decide(
                      {'action': 'revoke'},
                      '撤銷雙向委派授權？',
                      '停止這台電腦的代理委派。若無法連上 Den，請到 Tako 撤銷。已送出的模型請求仍可能計費。',
                      '撤銷授權',
                    ),
              icon: const Icon(Icons.link_off),
              label: const Text('撤銷雙向委派授權'),
            ),
          ],
        ],
      ),
    );
  }
}
