import 'package:flutter/material.dart';

import '../../data/subbridges.dart';
import '../common/adaptive.dart';

typedef _Json = Map<String, dynamic>;
const _scopes = {'once': '一次變更', 'run': '本次執行', 'persistent': '持續授權'};
const _operations = {
  'list_conversations': '列出對話',
  'create_conversation': '建立對話',
  'get_conversation_settings': '查看設定',
  'set_conversation_setting': '變更模型或推理強度',
  'continue_conversation': '交付任務',
  'follow_conversation': '讀取進度與逐字稿',
  'steer_conversation': '插入指示',
  'cancel_conversation': '取消任務',
  'respond_conversation_permission': '代為回應權限請求',
};
const _modes = {
  'user': '由使用者審查',
  'review': '由來源代理逐項審查',
  'auto_approve': '自動批准允許的工具請求',
};
String _when(int? ms) => ms == null
    ? '未設定'
    : DateTime.fromMillisecondsSinceEpoch(
        ms,
      ).toLocal().toString().split('.').first;

String _summary(_Json policy) => [
  '來源對話：${policy['sourceSessionId']}',
  if (policy['sourceRunId'] != null) '執行：${policy['sourceRunId']}',
  '目標：${policy['bridgeId']}',
  '有效範圍：${_scopes[policy['scope']]}',
  '到期時間：${_when(policy['expiresAt'])}',
  '代理：${policy['agents'].join('、')}',
  '模型：${policy['models'].join('、')}',
  '推理：${policy['reasoning'].join('、')}',
  '目錄：${policy['workspaces'].join('、')}',
  '操作：${[for (final key in policy['operations']) _operations[key] ?? key].join('、')}',
  '審查模式：${[for (final key in policy['permissions']) _modes[key] ?? key].join('、')}',
  '最多同時 ${policy['maxConcurrency']} 個，共 ${policy['maxTasks']} 個任務，每回合 ${policy['maxMinutes']} 分鐘。',
].join('\n');

class DelegationPoliciesPage extends StatefulWidget {
  const DelegationPoliciesPage({super.key, required this.manager});
  final SubbridgeController manager;

  @override
  State<DelegationPoliciesPage> createState() => _DelegationPoliciesPageState();
}

class _DelegationPoliciesPageState extends State<DelegationPoliciesPage> {
  late Future<_Json> _data = widget.manager.delegationPolicies();
  bool _busy = false;

  void _reload() {
    final data = widget.manager.delegationPolicies();
    setState(() {
      _data = data;
    });
  }

  Future<void> _revoke(_Json policy) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('撤銷委派授權？'),
        content: const Text('停止使用這份預先授權，不會取消已交付至其他電腦的工作。'),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: const Text('返回'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('撤銷'),
          ),
        ],
      ),
    );
    if (!mounted || ok != true) return;
    setState(() => _busy = true);
    try {
      await widget.manager.revokeDelegation(policy['id']);
      if (mounted) _reload();
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(const SnackBar(content: Text('無法確認撤銷結果，請重新整理')));
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _add(List<_Json> sources, List<Subbridge> peers) async {
    final saved = await Navigator.push<bool>(
      context,
      MaterialPageRoute(
        builder: (_) =>
            _GrantPage(manager: widget.manager, sources: sources, peers: peers),
      ),
    );
    if (mounted && saved == true) _reload();
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(
      title: const Text('跨電腦委派授權'),
      actions: [
        IconButton(
          tooltip: '重新整理',
          onPressed: _busy ? null : _reload,
          icon: const Icon(Icons.refresh),
        ),
      ],
    ),
    body: ContentFrame(
      child: FutureBuilder<_Json>(
        future: _data,
        builder: (context, snapshot) {
          if (snapshot.hasError) {
            return const Center(child: Text('無法讀取授權，請檢查連線及 Bridge 版本'));
          }
          if (snapshot.connectionState != ConnectionState.done) {
            return const Center(child: CircularProgressIndicator());
          }
          List<_Json> rows(String key) =>
              (snapshot.data![key] as List).cast<_Json>();
          final sources = rows('sources');
          final peers = widget.manager.peers
              .where((p) => p.scopes.contains('delegate') && p.supportsPolicies)
              .toList();
          final policies = rows('policies');
          final audit = rows('audit');
          return ListView(
            padding: const EdgeInsets.all(16),
            children: [
              Text(
                widget.manager.client.host.name,
                style: Theme.of(context).textTheme.titleLarge,
              ),
              const Text('不預先授權時，變更操作仍須逐次確認。委派授權僅對指定來源對話與目標電腦有效，不放寬沙箱限制。'),
              const SizedBox(height: 12),
              if (sources.isEmpty || peers.isEmpty)
                const Text('需有可用的來源對話，且已連結允許代理委派的目標電腦。')
              else
                FilledButton.icon(
                  onPressed: _busy ? null : () => _add(sources, peers),
                  icon: const Icon(Icons.add),
                  label: const Text('新增委派授權'),
                ),
              for (final policy in policies)
                ExpansionTile(
                  title: Text(
                    '${_scopes[policy['scope']]} · ${policy['sourceSessionId']}',
                  ),
                  subtitle: Text(
                    '${policy['bridgeId']}\n已使用 ${policy['used']} · 進行中 ${policy['active']}',
                  ),
                  children: [
                    SelectableText(_summary(policy)),
                    TextButton(
                      onPressed: _busy ? null : () => _revoke(policy),
                      child: const Text('撤銷授權'),
                    ),
                  ],
                ),
              const Divider(),
              Text('稽核紀錄', style: Theme.of(context).textTheme.titleMedium),
              if (audit.isEmpty) const Text('尚無紀錄'),
              for (final event in audit)
                ExpansionTile(
                  title: Text(
                    [event['event'], ?event['operation']].join(' · '),
                  ),
                  subtitle: Text(_when(event['at'])),
                  children: [
                    SelectableText(
                      [
                        for (final key in [
                          'sourceSessionId',
                          'bridgeId',
                          'deviceId',
                          'policyId',
                          'parentRunId',
                          'mutationId',
                        ])
                          if (event[key] != null) '$key: ${event[key]}',
                      ].join('\n'),
                    ),
                  ],
                ),
            ],
          );
        },
      ),
    ),
  );
}

class _GrantPage extends StatefulWidget {
  const _GrantPage({
    required this.manager,
    required this.sources,
    required this.peers,
  });
  final SubbridgeController manager;
  final List<_Json> sources;
  final List<Subbridge> peers;

  @override
  State<_GrantPage> createState() => _GrantPageState();
}

class _GrantPageState extends State<_GrantPage> {
  _Json? _source;
  Subbridge? _peer;
  final _agents = <String>{};
  final _operationsAllowed = <String>{};
  final _permissions = <String>{'user'};
  String _scope = 'once';
  final _models = TextEditingController(text: '@default');
  final _reasoning = TextEditingController(text: '@default');
  final _paths = TextEditingController(text: '@projectless');
  final _concurrency = TextEditingController(text: '1');
  final _tasks = TextEditingController(text: '1');
  final _minutes = TextEditingController(text: '15');
  final _ttl = TextEditingController(text: '60');
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    for (final field in [
      _models,
      _reasoning,
      _paths,
      _concurrency,
      _tasks,
      _minutes,
      _ttl,
    ]) {
      field.dispose();
    }
    super.dispose();
  }

  List<String> _lines(TextEditingController field) => field.text
      .split('\n')
      .map((s) => s.trim())
      .where((s) => s.isNotEmpty)
      .toSet()
      .toList();

  int _limit(TextEditingController input, int max) {
    final n = int.tryParse(input.text.trim());
    if (n == null || n < 1 || n > max) throw const FormatException();
    return n;
  }

  Future<void> _grant() async {
    if (_busy) return;
    setState(() => _error = null);
    try {
      final models = _lines(_models),
          reasoning = _lines(_reasoning),
          paths = _lines(_paths);
      if (_source == null ||
          _peer == null ||
          _agents.isEmpty ||
          _operationsAllowed.isEmpty ||
          _permissions.isEmpty ||
          [
            models,
            reasoning,
            paths,
          ].any((list) => list.isEmpty || list.any((s) => s.contains('*')))) {
        throw const FormatException();
      }
      if (_permissions.contains('review') !=
          _operationsAllowed.contains('respond_conversation_permission')) {
        setState(() => _error = '代理審查需要同時選取「代為回應權限請求」與「由來源代理逐項審查」。');
        return;
      }
      final policy = <String, dynamic>{
        'scope': _scope,
        'sourceSessionId': _source!['sessionId'],
        if (_scope == 'run') 'sourceRunId': _source!['runId'],
        'bridgeId': _peer!.bridgeId,
        'agents': _agents.toList(),
        'models': models,
        'reasoning': reasoning,
        'workspaces': paths,
        'operations': _operationsAllowed.toList(),
        'permissions': _permissions.toList(),
        'maxConcurrency': _limit(_concurrency, 32),
        'maxTasks': _limit(_tasks, 10000),
        'maxMinutes': _limit(_minutes, 1440),
        if (_ttl.text.trim().isNotEmpty)
          'expiresAt': DateTime.now()
              .add(Duration(minutes: _limit(_ttl, 525600)))
              .millisecondsSinceEpoch,
      };
      final ok = await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          scrollable: true,
          title: const Text('確認預先授權'),
          content: Text(
            '${_summary(policy)}\n\n這會取代相同來源與目標的舊授權。'
            '${_permissions.contains('auto_approve') ? '\n注意：在此範圍內，工具請求可能不經你確認即執行。' : ''}',
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context),
              child: const Text('返回'),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(context, true),
              child: const Text('確認授權'),
            ),
          ],
        ),
      );
      if (!mounted || ok != true) return;
      setState(() => _busy = true);
      await widget.manager.grantDelegation(policy);
      if (mounted) Navigator.pop(context, true);
    } on FormatException {
      if (mounted) {
        setState(() => _error = '請選取來源、目標、代理、操作與審查模式，填入明確的允許清單並核對數值範圍。');
      }
    } catch (e) {
      if (mounted) {
        setState(
          () => _error = e is SubbridgeException ? e.message : '請重新整理以確認授權結果',
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Widget _choices(Map<String, String> labels, Set<String> selected) => Wrap(
    spacing: 8,
    children: [
      for (final entry in labels.entries)
        FilterChip(
          label: Text(entry.value),
          selected: selected.contains(entry.key),
          onSelected: (allow) => setState(() {
            if (allow) {
              selected.add(entry.key);
            } else {
              selected.remove(entry.key);
            }
          }),
        ),
    ],
  );

  Widget _field(
    String label,
    TextEditingController controller, {
    bool numeric = false,
  }) => Padding(
    padding: const EdgeInsets.only(top: 14),
    child: TextField(
      controller: controller,
      decoration: InputDecoration(labelText: label),
      maxLines: numeric ? 1 : 4,
      minLines: 1,
      keyboardType: numeric ? TextInputType.number : TextInputType.multiline,
      autocorrect: false,
    ),
  );

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('新增委派授權')),
      body: ContentFrame(
        child: AbsorbPointer(
          absorbing: _busy,
          child: ListView(
            padding: const EdgeInsets.all(16),
            children: [
              DropdownButtonFormField<_Json>(
                decoration: const InputDecoration(labelText: '來源對話'),
                isExpanded: true,
                items: [
                  for (final source in widget.sources)
                    DropdownMenuItem(
                      value: source,
                      child: Text(
                        [?source['title'], source['sessionId']].join(' · '),
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                ],
                onChanged: (v) => setState(() {
                  _source = v;
                  _scope = 'once';
                }),
              ),
              DropdownButtonFormField<Subbridge>(
                decoration: const InputDecoration(labelText: '目標電腦'),
                isExpanded: true,
                items: [
                  for (final peer in widget.peers)
                    DropdownMenuItem(
                      value: peer,
                      child: Text(
                        '${peer.name} · ${peer.bridgeId}',
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                ],
                onChanged: (v) => setState(() {
                  _peer = v;
                  _agents.clear();
                }),
              ),
              const SizedBox(height: 16),
              const Text('授權範圍'),
              Wrap(
                spacing: 8,
                children: [
                  for (final scope in _scopes.entries)
                    ChoiceChip(
                      label: Text(scope.value),
                      selected: _scope == scope.key,
                      onSelected:
                          scope.key == 'run' && _source?['runId'] == null
                          ? null
                          : (_) => setState(() => _scope = scope.key),
                    ),
                ],
              ),
              const Text('一次變更只允許一個寫入操作；本次執行需來源對話正在執行。'),
              if (_peer != null) ...[
                const SizedBox(height: 16),
                const Text('目標代理'),
                if (_peer!.agentIds.isEmpty) const Text('無可用代理，請重新整理連線。'),
                _choices({for (final id in _peer!.agentIds) id: id}, _agents),
              ],
              const SizedBox(height: 16),
              const Text(
                '每行一個精確值，不接受萬用字元。@default 僅適用於未提供選項的代理；@projectless 表示無專案。',
              ),
              _field('模型 ID', _models),
              _field('推理強度 ID', _reasoning),
              _field('目標工作目錄（絕對路徑）', _paths),
              const SizedBox(height: 16),
              const Text('允許操作'),
              _choices(_operations, _operationsAllowed),
              const SizedBox(height: 16),
              const Text('允許審查模式'),
              _choices(_modes, _permissions),
              _field('同時執行上限（1–32）', _concurrency, numeric: true),
              _field('任務總上限（1–10000）', _tasks, numeric: true),
              _field('每回合分鐘（1–1440）', _minutes, numeric: true),
              _field('授權分鐘（1–525600，留白不過期）', _ttl, numeric: true),
              if (_error != null)
                Text(
                  _error!,
                  style: TextStyle(color: Theme.of(context).colorScheme.error),
                ),
              const SizedBox(height: 12),
              FilledButton(
                onPressed: _busy ? null : _grant,
                child: const Text('檢閱授權'),
              ),
              const SizedBox(height: 36),
            ],
          ),
        ),
      ),
    );
  }
}
