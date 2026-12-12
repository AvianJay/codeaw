import 'dart:async';

import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../../app_state.dart';
import '../../data/companion.dart';
import '../../data/session_controller.dart';
import '../chat/chat_page.dart';
import '../chat/execution_options.dart';
import '../common/adaptive.dart';
import '../common/error_text.dart';
import 'companion_manage.dart';
import 'pet_sprite.dart';

/// The companion's own screen: its main chat under a header with the animated pet.
class CompanionPage extends StatefulWidget {
  const CompanionPage({super.key});

  @override
  State<CompanionPage> createState() => _CompanionPageState();
}

class _CompanionPageState extends State<CompanionPage> {
  String? _sessionId;
  Object? _error;
  bool _opening = false;
  CompanionApi? _api;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final api = AppScope.of(context).companion;
    if (!identical(api, _api)) {
      _api = api;
      _sessionId = null;
      unawaited(_open());
    }
  }

  Future<void> _open() async {
    final api = _api;
    if (api == null || _opening) return;
    final brief = api.client.companion;
    if (brief == null || !brief.enabled || !brief.configured) {
      await api.refresh();
      if (!mounted) return;
      if (!(api.info?.enabled ?? false) || !(api.info?.configured ?? false)) {
        setState(() {});
        return;
      }
    }
    _opening = true;
    try {
      final id = brief?.homeSessionId ?? await api.home();
      if (mounted) setState(() { _sessionId = id; _error = null; });
      // Learns the home chat's id, so notifications for it open this screen.
      unawaited(api.refresh());
    } catch (e) {
      if (mounted) setState(() => _error = e);
    } finally {
      _opening = false;
    }
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final api = state.companion;
    final client = state.client;
    if (api == null || client == null) return const Scaffold(body: Center(child: Text('尚未連線到電腦')));
    if (client.companion == null && client.isOnline) {
      return _Message(title: '夥伴', text: '這台電腦的 bridge 版本還不支援夥伴，請先更新 bridge。');
    }
    final id = _sessionId;
    if (id == null) {
      final info = api.info;
      if (info != null && (!info.enabled || !info.configured)) {
        return CompanionSetup(onDone: () { setState(() {}); unawaited(_open()); });
      }
      if (_error != null) {
        return _Message(title: '夥伴', text: errorText('${_error!}'), action: FilledButton(onPressed: _open, child: const Text('重試')));
      }
      return const Scaffold(body: Center(child: CircularProgressIndicator()));
    }
    return ListenableBuilder(
      listenable: api,
      builder: (context, _) {
        final name = api.info?.name ?? client.companion?.name ?? '喵喵';
        final petId = api.info == null ? client.companion?.petId : api.info!.petId;
        return ChatPage(
          key: ValueKey('companion:$id'),
          sessionId: id,
          appBarBuilder: (context, c) => _CompanionHeader(controller: c, name: name, petId: petId, paused: api.info?.json['paused'] == true),
          emptyBuilder: (context) => Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              PetSprite(petId: petId, mood: PetMood.waving, size: 120),
              const SizedBox(height: 12),
              Text('嗨，我是$name', style: Theme.of(context).textTheme.titleMedium),
              const SizedBox(height: 4),
              Text('想聊什麼、要我幫忙做什麼，或請我之後提醒你都可以', style: TextStyle(color: Theme.of(context).colorScheme.outline, fontSize: 13)),
            ],
          ),
        );
      },
    );
  }
}

class _Message extends StatelessWidget {
  const _Message({required this.title, required this.text, this.action});
  final String title;
  final String text;
  final Widget? action;

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(title: Text(title)),
        body: Center(
          child: Padding(
            padding: const EdgeInsets.all(24),
            child: Column(mainAxisSize: MainAxisSize.min, children: [
              Text(text, textAlign: TextAlign.center),
              if (action != null) ...[const SizedBox(height: 16), action!],
            ]),
          ),
        ),
      );
}

/// The header: pet, name and what the companion is doing right now.
class _CompanionHeader extends StatefulWidget implements PreferredSizeWidget {
  const _CompanionHeader({required this.controller, required this.name, this.petId, required this.paused});
  final bool paused;
  final SessionController controller;
  final String name;
  final String? petId;

  @override
  Size get preferredSize => const Size.fromHeight(68);

  @override
  State<_CompanionHeader> createState() => _CompanionHeaderState();
}

class _CompanionHeaderState extends State<_CompanionHeader> {
  PetMood _mood = PetMood.waving;
  bool _wasRunning = false;
  int _seenMessages = -1;

  PetMood _current() {
    final c = widget.controller;
    if (c.error != null) return PetMood.failed;
    if (c.pending.isNotEmpty || c.timeline.state == 'requires_action') return PetMood.waiting;
    if (c.running) return PetMood.running;
    return PetMood.idle;
  }

  @override
  Widget build(BuildContext context) {
    final c = widget.controller;
    final scheme = Theme.of(context).colorScheme;
    final running = c.running;
    final current = _current();
    final messages = c.timeline.items.length;
    if (current != PetMood.idle) {
      _mood = current;
    } else if (_wasRunning && !running) {
      _mood = PetMood.review;
    } else if (_seenMessages >= 0 && messages > _seenMessages && !running) {
      // Something arrived without the user asking: a wake-up message.
      _mood = PetMood.jumping;
    } else if (_mood == PetMood.running || _mood == PetMood.waiting || _mood == PetMood.failed) {
      _mood = PetMood.idle;
    }
    _wasRunning = running;
    _seenMessages = messages;
    final status = switch (current) {
      PetMood.failed => '出了點問題',
      PetMood.waiting => '等你回覆',
      PetMood.running => c.timeline.activeTool?.title ?? '正在想…',
      _ => !c.client.isOnline ? '電腦離線' : widget.paused ? '已暫停' : '在線上',
    };
    return AppBar(
      toolbarHeight: 68,
      automaticallyImplyLeading: false,
      leading: useWideLayout(context)
          ? null
          : BackButton(onPressed: () => GoRouter.of(context).canPop() ? context.pop() : context.go('/')),
      titleSpacing: useWideLayout(context) ? 16 : 0,
      title: Row(
        children: [
          PetSprite(petId: widget.petId, mood: _mood, size: 52),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(widget.name, style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w600)),
                Text(status, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12.5, color: scheme.outline)),
              ],
            ),
          ),
        ],
      ),
      actions: [
        IconButton(
          tooltip: '記憶',
          icon: const Icon(Icons.psychology_alt_outlined),
          onPressed: () => context.push('/companion/manage?tab=memory'),
        ),
        IconButton(
          tooltip: '排程與任務',
          icon: const Icon(Icons.alarm_rounded),
          onPressed: () => context.push(widget.paused ? '/companion/manage?tab=tasks' : '/companion/manage?tab=schedules'),
        ),
        IconButton(
          tooltip: '顯示與執行紀錄',
          icon: const Icon(Icons.tune_rounded),
          onPressed: () => showExecutionOptions(context, c, companionSettings: true),
        ),
      ],
    );
  }
}

/// First run: where the companion's model comes from.
class CompanionSetup extends StatefulWidget {
  const CompanionSetup({super.key, required this.onDone});
  final VoidCallback onDone;

  @override
  State<CompanionSetup> createState() => _CompanionSetupState();
}

class _CompanionSetupState extends State<CompanionSetup> {
  final _url = TextEditingController();
  final _key = TextEditingController();
  final _model = TextEditingController(text: 'claude-sonnet-5-5');
  bool _saving = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    final info = AppScope.read(context).companion?.info;
    if (info != null) {
      if (info.baseUrl.isNotEmpty && info.baseUrl != 'https://api.openai.com/v1') _url.text = info.baseUrl;
      if (info.model.isNotEmpty) _model.text = info.model;
    }
  }

  @override
  void dispose() {
    _url.dispose();
    _key.dispose();
    _model.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    final api = AppScope.read(context).companion;
    if (api == null) return;
    setState(() { _saving = true; _error = null; });
    try {
      await api.configure({
        'enabled': true,
        if (_url.text.trim().isNotEmpty) 'baseUrl': _url.text.trim(),
        if (_key.text.trim().isNotEmpty) 'apiKey': _key.text.trim(),
        if (_model.text.trim().isNotEmpty) 'model': _model.text.trim(),
      });
      if (!(api.info?.configured ?? false)) {
        setState(() => _error = '請輸入 API key');
        return;
      }
      widget.onDone();
    } catch (e) {
      setState(() => _error = errorText('$e'));
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Scaffold(
      appBar: AppBar(title: const Text('設定夥伴')),
      body: ListView(
        padding: const EdgeInsets.all(20),
        children: [
          const Center(child: PetSprite(mood: PetMood.waving, size: 96)),
          const SizedBox(height: 12),
          Text('夥伴住在你的電腦上，可以操作電腦、記住你的事、主動提醒你，並把寫程式的工作交給 Claude Code 或 Codex。',
              style: TextStyle(color: scheme.onSurfaceVariant, height: 1.4)),
          const SizedBox(height: 20),
          TextField(controller: _url, decoration: const InputDecoration(labelText: 'API 位址（OpenAI 相容，例如 CPA 網址）', hintText: 'https://api.openai.com/v1')),
          const SizedBox(height: 12),
          TextField(controller: _key, obscureText: true, decoration: const InputDecoration(labelText: 'API key（只存在電腦上）')),
          const SizedBox(height: 12),
          TextField(controller: _model, decoration: const InputDecoration(labelText: '模型')),
          if (_error != null) Padding(padding: const EdgeInsets.only(top: 12), child: Text(_error!, style: TextStyle(color: scheme.error))),
          const SizedBox(height: 20),
          FilledButton(onPressed: _saving ? null : _save, child: Text(_saving ? '儲存中…' : '開始使用')),
        ],
      ),
    );
  }
}

/// Opens the companion screen.
void openCompanion(BuildContext context) => context.push('/companion');

/// Re-exported so routes can build the management page.
typedef CompanionManageRoute = CompanionManagePage;
