import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../../app_state.dart';
import '../../data/subbridges.dart';
import '../common/adaptive.dart';
import '../sessions/host_sheet.dart';
import 'delegation_policies.dart';
import 'subbridge_ssh.dart';

class SubbridgesPage extends StatefulWidget {
  const SubbridgesPage({super.key});

  @override
  State<SubbridgesPage> createState() => _SubbridgesPageState();
}

class _SubbridgesPageState extends State<SubbridgesPage> {
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) unawaited(AppScope.read(context).subbridges?.refresh());
    });
  }

  Future<void> _perform(
    Future<void> Function() operation, {
    String? confirm,
    String? details,
    bool warn = false,
  }) async {
    if (_busy) return;
    if (confirm != null) {
      final ok = await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          scrollable: true,
          icon: warn
              ? Icon(
                  Icons.warning_amber_rounded,
                  color: Theme.of(context).colorScheme.error,
                )
              : null,
          title: Text('$confirm？'),
          content: Text(details!),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context),
              child: const Text('取消'),
            ),
            FilledButton(
              style: warn
                  ? FilledButton.styleFrom(
                      backgroundColor: Theme.of(context).colorScheme.error,
                      foregroundColor: Theme.of(context).colorScheme.onError,
                    )
                  : null,
              onPressed: () => Navigator.pop(context, true),
              child: Text(confirm),
            ),
          ],
        ),
      );
      if (!mounted || ok != true) return;
    }
    setState(() => _busy = true);
    try {
      await operation();
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(e is SubbridgeException ? e.message : '操作失敗，請重試'),
          ),
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  void _ssh(SubbridgeController manager, [Subbridge? peer]) {
    Navigator.of(context, rootNavigator: true).push(
      MaterialPageRoute<void>(
        builder: (_) => SubbridgeSshPage(manager: manager, peer: peer),
      ),
    );
  }

  Future<void> _terminalAccess(
    SubbridgeController manager,
    Subbridge peer,
    bool enabled,
  ) {
    final local = manager.client.host;
    final direction =
        '來源：${peer.name}（${peer.bridgeId}）\n執行：${local.name}（${local.bridgeId}）';
    return _perform(
      () => manager.setAgentTerminalAccess(peer, enabled: enabled),
      confirm: enabled ? '允許代理使用終端機' : '撤銷代理終端機權限',
      warn: enabled,
      details: enabled
          ? '$direction\n\n'
                '「${peer.name}」的代理可在「${local.name}」執行系統指令，取得 Bridge 所在帳號的完整權限，不受沙箱限制。'
                '\n\n代理只能控制自己的獨立終端機，不能接管手機的分頁。每次寫入都需由來源電腦的使用者確認。'
                '\n\n代理可讀取終端機輸出。請勿輸入或顯示密碼、金鑰等機密。這是單向授權。'
          : '$direction\n\n不再允許「${peer.name}」的代理操作「${local.name}」的終端機。反向授權不受影響。',
    );
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final manager = state.subbridges!;
    final client = manager.client;
    return Scaffold(
      appBar: AppBar(
        title: const Text('Subbridge'),
        actions: [
          IconButton(
            tooltip: '切換電腦',
            onPressed: () => showHostSheet(context),
            icon: const Icon(Icons.swap_horiz_rounded),
          ),
        ],
      ),
      body: ContentFrame(
        child: ListenableBuilder(
          listenable: Listenable.merge([manager, client]),
          builder: (context, _) {
            final online =
                client.isOnline && manager.secure && client.supportsSubbridges;
            final manage = manager.canManage && online && !_busy;
            return RefreshIndicator(
              onRefresh: manager.refresh,
              child: ListView(
                physics: const AlwaysScrollableScrollPhysics(),
                padding: const EdgeInsets.all(16),
                children: [
                  ListTile(
                    contentPadding: EdgeInsets.zero,
                    title: Text(client.host.name),
                    subtitle: Text(client.host.bridgeId ?? '目前的電腦'),
                    trailing: IconButton(
                      tooltip: '重新整理',
                      icon: const Icon(Icons.refresh_rounded),
                      onPressed: client.isOnline
                          ? manager.refresh
                          : client.reconnectNow,
                    ),
                  ),
                  if (manager.loading || _busy) const LinearProgressIndicator(),
                  if (manager.canManage)
                    ListTile(
                      contentPadding: EdgeInsets.zero,
                      leading: const Icon(Icons.policy_outlined),
                      title: const Text('跨電腦委派授權'),
                      subtitle: const Text('設定範圍、撤銷授權及查看稽核紀錄'),
                      trailing: const Icon(Icons.chevron_right_rounded),
                      onTap: !manage
                          ? null
                          : () =>
                                Navigator.of(context, rootNavigator: true).push(
                                  MaterialPageRoute<void>(
                                    builder: (_) => DelegationPoliciesPage(
                                      manager: manager,
                                    ),
                                  ),
                                ),
                    ),
                  if (!client.isOnline)
                    const Text('管理電腦離線。仍可從切換電腦選單直接連上已授權的 Subbridge。')
                  else if (!client.supportsSubbridges)
                    const Text('請更新電腦上的 Bridge。')
                  else if (!manager.secure)
                    const Text('為保護 SSH 和裝置憑證，請使用支援身分驗證的安全連線。')
                  else if (manager.canManage) ...[
                    FilledButton.icon(
                      onPressed: manage ? () => _ssh(manager) : null,
                      icon: const Icon(Icons.add_rounded),
                      label: const Text('透過 SSH 加入 Linux 電腦'),
                    ),
                    const SizedBox(height: 12),
                    const Text(
                      kIsWeb
                          ? '網頁版只連線到目前的網站。請在原生 App 同步裝置與切換電腦。'
                          : 'SSH 只用於安裝與維護。切換後會直接連線，對話與終端機仍在各自的電腦上執行。',
                    ),
                  ] else if (!manager.loading && manager.error == null)
                    const Text('請切回直接配對的電腦以管理 Subbridge。'),
                  if (manager.error case final error?)
                    Text(
                      error,
                      style: TextStyle(
                        color: Theme.of(context).colorScheme.error,
                      ),
                    ),
                  const SizedBox(height: 16),
                  for (final peer in manager.peers)
                    _peer(state, manager, peer, manage),
                  if (manager.canManage && manager.devices.isNotEmpty)
                    ExpansionTile(
                      title: const Text('已授權的裝置'),
                      children: [
                        for (final device in manager.devices)
                          ListTile(
                            title: Text(device['name'] as String),
                            subtitle: Text(
                              [
                                device['id'],
                                if (device['issuer'] != null)
                                  '來自 ${device['issuer']['bridgeId']}',
                              ].join('\n'),
                            ),
                            trailing: device['id'] == client.host.deviceId
                                ? const Text('本機')
                                : IconButton(
                                    tooltip: '撤銷裝置授權',
                                    icon: const Icon(Icons.link_off_rounded),
                                    onPressed: !manage
                                        ? null
                                        : () => _perform(
                                            () => manager.revoke(
                                              device['id'] as String,
                                            ),
                                            confirm: '撤銷裝置授權',
                                            details:
                                                '「${device['name']}」將無法使用這份授權。離線的電腦會在重新連線後同步撤銷。',
                                          ),
                                  ),
                          ),
                      ],
                    ),
                  const SizedBox(height: 36),
                ],
              ),
            );
          },
        ),
      ),
    );
  }

  Widget _peer(
    AppState state,
    SubbridgeController manager,
    Subbridge peer,
    bool manage,
  ) {
    final theme = Theme.of(context);
    final saved = state.hosts
        .where((h) => h.bridgeId == peer.bridgeId)
        .firstOrNull;
    final usage = [
      if (peer.activeSessions != null) '${peer.activeSessions} 個活動對話',
      if (peer.cpuPercent != null) 'CPU ${peer.cpuPercent!.round()}%',
      if (peer.ramUsedBytes != null && peer.ramTotalBytes != null)
        'RAM ${_gib(peer.ramUsedBytes!)}/${_gib(peer.ramTotalBytes!)} GiB',
    ];
    final online = manager.client.isOnline && peer.online;
    return Card(
      margin: const EdgeInsets.only(bottom: 12),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(peer.name, style: theme.textTheme.titleMedium),
                ),
                Text(
                  !manager.client.isOnline
                      ? '未知'
                      : online
                      ? '線上'
                      : '離線',
                  style: TextStyle(
                    color: online
                        ? theme.colorScheme.primary
                        : theme.colorScheme.outline,
                  ),
                ),
              ],
            ),
            SelectableText(peer.bridgeId, style: theme.textTheme.bodySmall),
            const SizedBox(height: 8),
            if (peer.version != null) Text('Bridge ${peer.version}'),
            if (online && usage.isNotEmpty) Text(usage.join(' · ')),
            if (online)
              Text(
                'Agents：${peer.agents.isEmpty ? '—' : peer.agents.join('、')}',
              ),
            Text(
              [
                if (peer.scopes.contains('devices')) '雙向裝置授權',
                if (peer.scopes.contains('delegate')) '雙向代理委派',
                if (peer.scopes.isEmpty) '僅管理',
              ].join(' · '),
            ),
            if (peer.urls.isEmpty && peer.scopes.contains('devices'))
              const Text('未提供安全的直連位址'),
            if (peer.supportsTerminalAccess && peer.outboundAgentTerminal)
              Text(
                '${online ? '對方已授權' : '上次連線時對方已授權'}：「${manager.client.host.name}」的代理 → 「${peer.name}」的獨立終端機',
              ),
            if (manager.canManage && peer.scopes.contains('delegate'))
              if (peer.supportsTerminalAccess &&
                  peer.allowAgentTerminal != null)
                SwitchListTile(
                  contentPadding: EdgeInsets.zero,
                  title: const Text('允許對方代理使用這台電腦的終端機'),
                  subtitle: Text(
                    '「${peer.name}」的代理 → 「${manager.client.host.name}」的獨立終端機',
                  ),
                  value: peer.allowAgentTerminal!,
                  onChanged: manage && !manager.loading
                      ? (enabled) => _terminalAccess(manager, peer, enabled)
                      : null,
                )
              else
                const Text('此連結不支援代理終端機授權，請更新 Bridge 並重新連結。'),
            Wrap(
              spacing: 4,
              children: [
                if (saved != null)
                  TextButton(
                    onPressed: _busy
                        ? null
                        : () => _perform(() async {
                            final router = GoRouter.of(context);
                            await state.setHost(saved);
                            router.go('/');
                          }),
                    child: const Text('直接連線'),
                  )
                else if (manager.hidden(peer.bridgeId) &&
                    peer.scopes.contains('devices'))
                  TextButton(
                    onPressed: !manage
                        ? null
                        : () => _perform(() => manager.restore(peer.bridgeId)),
                    child: const Text('恢復同步'),
                  ),
                if (manager.canManage) ...[
                  TextButton(
                    onPressed: manage ? () => _ssh(manager, peer) : null,
                    child: const Text('SSH 維護'),
                  ),
                  TextButton(
                    onPressed: !manage
                        ? null
                        : () => _perform(
                            () => manager.forget(peer.bridgeId),
                            confirm: '解除信任',
                            details: '不會解除安裝「${peer.name}」。若遠端離線，請在另一端也解除信任。',
                          ),
                    child: const Text('解除信任'),
                  ),
                ],
              ],
            ),
          ],
        ),
      ),
    );
  }

  String _gib(int bytes) => (bytes / 1073741824).toStringAsFixed(1);
}
