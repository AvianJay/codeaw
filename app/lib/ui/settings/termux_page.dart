import 'dart:async';

import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../../app_state.dart';
import '../../data/agent_admin.dart';
import '../common/adaptive.dart';
import '../common/error_text.dart';

/// In-app Termux capabilities, runit services, Termux:Boot autostart, wake-lock & pkg installer.
class TermuxPage extends StatefulWidget {
  const TermuxPage({super.key});

  @override
  State<TermuxPage> createState() => _TermuxPageState();
}

class _TermuxPageState extends State<TermuxPage> {
  AgentAdminApi? _api;
  TermuxStatus? _status;
  bool _loading = true;
  bool _busy = false;
  String? _installingPkg;
  String? _error;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final client = AppScope.of(context).client;
    if (client != null && !identical(_api?.client, client)) {
      _api = AgentAdminApi(client);
      unawaited(_load());
    }
  }

  Future<void> _load() async {
    final api = _api;
    if (api == null) return;
    if (_status == null) setState(() => _loading = true);
    try {
      final st = await api.termuxStatus();
      if (!mounted) return;
      setState(() {
        _status = st;
        _error = null;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = errorText('$e');
        _loading = false;
      });
    }
  }

  Future<void> _serviceAction(String action) async {
    final api = _api;
    if (api == null || _busy) return;
    setState(() => _busy = true);
    try {
      final res = await api.termuxService(action);
      if (!mounted) return;
      setState(() => _status = res.status);
      if (action == 'logs') {
        await showDialog<void>(
          context: context,
          builder: (ctx) => AlertDialog(
            title: const Text('Termux 服務日誌'),
            content: SizedBox(
              width: 520,
              child: SingleChildScrollView(
                child: SelectableText(
                  res.output,
                  style: const TextStyle(
                    fontFamily: 'JetBrainsMono',
                    fontSize: 12,
                  ),
                ),
              ),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(ctx),
                child: const Text('關閉'),
              ),
            ],
          ),
        );
      } else {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(res.output)),
        );
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(errorText('$e'))),
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _toggle(Future<TermuxStatus> Function() run, String okText) async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      final st = await run();
      if (!mounted) return;
      setState(() => _status = st);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(okText)));
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(errorText('$e'))),
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _installPkg(TermuxPackageInfo pkg) async {
    final api = _api;
    if (api == null || _busy) return;
    setState(() {
      _busy = true;
      _installingPkg = pkg.id;
    });
    try {
      final res = await api.termuxInstallPackage(pkg.id);
      if (!mounted) return;
      setState(() => _status = res.status);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('已安裝 ${pkg.id}')),
      );
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(errorText('$e'))),
        );
      }
    } finally {
      if (mounted) {
        setState(() {
          _busy = false;
          _installingPkg = null;
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final api = _api;
    final scheme = Theme.of(context).colorScheme;
    return Scaffold(
      appBar: AppBar(
        title: const Text('Termux 環境與服務'),
        actions: [
          IconButton(
            tooltip: '重新偵測',
            icon: const Icon(Icons.refresh_rounded),
            onPressed: _busy ? null : _load,
          ),
        ],
      ),
      body: api == null
          ? const Center(child: Text('尚未連線'))
          : _loading
          ? const Center(child: CircularProgressIndicator())
          : _error != null
          ? Center(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(_error!, textAlign: TextAlign.center),
                  const SizedBox(height: 12),
                  FilledButton(onPressed: _load, child: const Text('重試')),
                ],
              ),
            )
          : ContentScrollFrame(
              builder: (context, padding) {
                final st = _status!;
                return RefreshIndicator(
                  onRefresh: _load,
                  child: ListView(
                    padding: padding.add(const EdgeInsets.fromLTRB(4, 10, 4, 32)),
                    children: [
                      Card.outlined(
                        child: ListTile(
                          leading: const Icon(Icons.smart_toy_outlined),
                          title: const Text('在 Termux 安裝其他 Agent'),
                          subtitle: const Text(
                            '支援 ACP Registry npm / uvx 套件（Claude Code、Gemini CLI、Kimi Code、Pi、Qwen 等）與自訂 npm 套件',
                          ),
                          trailing: const Icon(Icons.chevron_right_rounded),
                          onTap: () => context.push('/agents?tab=install'),
                        ),
                      ),
                      const SizedBox(height: 16),
                      Text(
                        'Termux 背景服務 (termux-services / runit)',
                        style: Theme.of(context).textTheme.titleSmall?.copyWith(
                          color: scheme.primary,
                        ),
                      ),
                      const SizedBox(height: 6),
                      Card.outlined(
                        child: Padding(
                          padding: const EdgeInsets.all(14),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Row(
                                children: [
                                  Icon(
                                    st.serviceRunning
                                        ? Icons.play_circle_filled_rounded
                                        : st.serviceInstalled
                                        ? Icons.pause_circle_outline_rounded
                                        : Icons.miscellaneous_services_outlined,
                                    color: st.serviceRunning
                                        ? scheme.primary
                                        : scheme.outline,
                                  ),
                                  const SizedBox(width: 10),
                                  Expanded(
                                    child: Column(
                                      crossAxisAlignment: CrossAxisAlignment.start,
                                      children: [
                                        Text(
                                          st.serviceName,
                                          style: const TextStyle(
                                            fontWeight: FontWeight.w600,
                                          ),
                                        ),
                                        Text(
                                          st.serviceStatusText,
                                          style: TextStyle(
                                            fontSize: 12.5,
                                            color: scheme.onSurfaceVariant,
                                          ),
                                        ),
                                      ],
                                    ),
                                  ),
                                ],
                              ),
                              const SizedBox(height: 12),
                              Wrap(
                                spacing: 8,
                                runSpacing: 8,
                                children: [
                                  if (!st.serviceInstalled)
                                    FilledButton.icon(
                                      onPressed: _busy || !st.svAvailable
                                          ? null
                                          : () => _serviceAction('install'),
                                      icon: const Icon(Icons.install_mobile_rounded, size: 18),
                                      label: const Text('安裝 runit 服務'),
                                    )
                                  else ...[
                                    FilledButton.tonalIcon(
                                      onPressed: _busy
                                          ? null
                                          : () => _serviceAction(
                                              st.serviceRunning ? 'restart' : 'start',
                                            ),
                                      icon: Icon(
                                        st.serviceRunning
                                            ? Icons.restart_alt_rounded
                                            : Icons.play_arrow_rounded,
                                        size: 18,
                                      ),
                                      label: Text(st.serviceRunning ? '重啟' : '啟動'),
                                    ),
                                    if (st.serviceRunning)
                                      OutlinedButton.icon(
                                        onPressed: _busy
                                            ? null
                                            : () => _serviceAction('stop'),
                                        icon: const Icon(Icons.stop_rounded, size: 18),
                                        label: const Text('停止'),
                                      ),
                                    OutlinedButton.icon(
                                      onPressed: _busy
                                          ? null
                                          : () => _serviceAction('logs'),
                                      icon: const Icon(Icons.article_outlined, size: 18),
                                      label: const Text('日誌'),
                                    ),
                                    TextButton(
                                      onPressed: _busy
                                          ? null
                                          : () => _serviceAction('uninstall'),
                                      child: Text(
                                        '解除安裝',
                                        style: TextStyle(color: scheme.error),
                                      ),
                                    ),
                                  ],
                                ],
                              ),
                            ],
                          ),
                        ),
                      ),
                      const SizedBox(height: 16),
                      Text(
                        '常駐與電源控制',
                        style: Theme.of(context).textTheme.titleSmall?.copyWith(
                          color: scheme.primary,
                        ),
                      ),
                      const SizedBox(height: 6),
                      Card.outlined(
                        child: Column(
                          children: [
                            SwitchListTile(
                              secondary: const Icon(Icons.bolt_rounded),
                              title: const Text('Wake Lock 喚醒鎖'),
                              subtitle: Text(
                                st.wakeLockSupported
                                    ? '保持 CPU 喚醒，避免背景執行長回合時被 Android 休眠中斷'
                                    : '找不到 termux-wake-lock 指令',
                              ),
                              value: st.wakeLockHeld,
                              onChanged: _busy || !st.wakeLockSupported
                                  ? null
                                  : (v) => _toggle(
                                      () => api.termuxWakeLock(v),
                                      v ? '已啟用 Termux Wake Lock' : '已釋放 Wake Lock',
                                    ),
                            ),
                            const Divider(height: 1),
                            SwitchListTile(
                              secondary: const Icon(Icons.power_settings_new_rounded),
                              title: const Text('Termux:Boot 開機自動啟動'),
                              subtitle: Text(
                                st.bootInstalled
                                    ? '已寫入 ${st.bootPath}（需安裝 Termux:Boot App）'
                                    : '在 ~/.termux/boot 建立開機自動啟動腳本（搭配 Termux:Boot App）',
                              ),
                              value: st.bootInstalled,
                              onChanged: _busy
                                  ? null
                                  : (v) => _toggle(
                                      () => api.termuxAutostart(v),
                                      v ? '已建立 Termux:Boot 開機腳本' : '已移除 Termux:Boot 腳本',
                                    ),
                            ),
                            const Divider(height: 1),
                            SwitchListTile(
                              secondary: const Icon(Icons.terminal_rounded),
                              title: const Text('設定 terminal.tmux'),
                              subtitle: Text(
                                st.tmuxAvailable
                                    ? '已安裝 tmux；寫入 config.yaml 的 terminal.tmux 偏好'
                                    : '尚未安裝 tmux，請先於下方安裝 tmux 套件',
                              ),
                              value: st.tmuxEnabled,
                              onChanged: _busy || !st.tmuxAvailable
                                  ? null
                                  : (v) => _toggle(
                                      () => api.termuxTmux(v),
                                      v ? '已開啟 terminal.tmux' : '已關閉 terminal.tmux',
                                    ),
                            ),
                          ],
                        ),
                      ),
                      const SizedBox(height: 16),
                      Text(
                        'Termux 擴充套件 (pkg install)',
                        style: Theme.of(context).textTheme.titleSmall?.copyWith(
                          color: scheme.primary,
                        ),
                      ),
                      const SizedBox(height: 6),
                      Card.outlined(
                        child: Column(
                          children: [
                            for (final (i, pkg) in st.packages.indexed) ...[
                              if (i > 0) const Divider(height: 1),
                              ListTile(
                                title: Text(pkg.label),
                                subtitle: Text(pkg.description),
                                trailing: pkg.installed
                                    ? Chip(
                                        visualDensity: VisualDensity.compact,
                                        avatar: Icon(
                                          Icons.check_rounded,
                                          size: 16,
                                          color: scheme.primary,
                                        ),
                                        label: const Text('已安裝'),
                                      )
                                    : FilledButton.tonal(
                                        onPressed: _busy
                                            ? null
                                            : () => _installPkg(pkg),
                                        child: _installingPkg == pkg.id
                                            ? const SizedBox(
                                                width: 14,
                                                height: 14,
                                                child: CircularProgressIndicator(
                                                  strokeWidth: 2,
                                                ),
                                              )
                                            : const Text('安裝'),
                                      ),
                              ),
                            ],
                          ],
                        ),
                      ),
                      const SizedBox(height: 12),
                      Text(
                        'Node ${st.nodeVersion} · PREFIX: ${st.prefix}',
                        style: TextStyle(
                          fontSize: 12,
                          fontFamily: 'JetBrainsMono',
                          color: scheme.outline,
                        ),
                      ),
                    ],
                  ),
                );
              },
            ),
    );
  }
}
