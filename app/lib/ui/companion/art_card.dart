import 'package:flutter/material.dart';

import '../../app_state.dart';
import '../../data/companion.dart';
import '../../data/session_controller.dart';
import 'pet_sprite.dart';
import 'portrait_editor.dart';

/// Replaying an old card never starts generation. Only fetch a still-live
/// reference from its own session; never build a request from tool output.
class CompanionArtCard extends StatefulWidget {
  const CompanionArtCard({
    super.key,
    required this.controller,
    required this.card,
  });
  final SessionController controller;
  final Map<String, dynamic> card;

  @override
  State<CompanionArtCard> createState() => _CompanionArtCardState();
}

class _CompanionArtCardState extends State<CompanionArtCard> {
  CompanionApi? _api;
  CompanionInfo? _saved;
  String? _model;
  String? _notice;
  bool _open = false;
  bool _failed = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final api = AppScope.of(context).companion;
    if (identical(api, _api)) return;
    _api = api;
    _saved = null;
    _model = null;
    _failed = false;
    _notice = null;
    _open = false;
    if (api != null && identical(api.client, widget.controller.client)) {
      _load(api);
    }
  }

  Future<void> _load(CompanionApi api) async {
    final card = widget.card;
    final id = card['draftId'];
    final expires = card['expiresAt'];
    const ended = '繪圖提案已結束';
    if (id is! String ||
        id.isEmpty ||
        expires is! int ||
        expires <= DateTime.now().millisecondsSinceEpoch) {
      _notice = ended;
      return;
    }
    try {
      final saved = await api.reviewArt(widget.controller.sessionId, id);
      if (!mounted || !identical(_api, api)) return;
      if (saved == null ||
          saved.artDrafts.single.animated != card['animated']) {
        setState(() => _notice = ended);
        return;
      }
      if (!saved.enabled ||
          !saved.configured ||
          saved.json['paused'] == true ||
          saved.json['provider'] == 'den') {
        setState(() => _notice = '目前無法生圖，請先啟用支援圖片的連線。');
        return;
      }
      final models = await api.portraitModels(saved);
      if (!mounted || !identical(_api, api)) return;
      setState(() {
        _saved = saved;
        _model =
            models
                .where(
                  (m) =>
                      m.split('/').last.toLowerCase().startsWith('gpt-image'),
                )
                .firstOrNull ??
            models.firstOrNull;
      });
    } catch (_) {
      if (mounted && identical(_api, api)) setState(() => _failed = true);
    }
  }

  Future<void> _review({required bool generate}) async {
    final api = _api!;
    if (_open || !identical(AppScope.read(context).companion, api)) return;
    setState(() => _open = true);
    final applied = await showChatArtReview(
      context,
      api: api,
      saved: _saved!,
      sessionId: widget.controller.sessionId,
      model: _model,
      generate: generate,
    );
    if (!mounted || !identical(_api, api)) return;
    setState(() {
      _open = false;
      if (applied) _notice = '已套用到夥伴頭像';
    });
  }

  @override
  Widget build(BuildContext context) {
    final api = _api;
    if (api == null || !identical(api.client, widget.controller.client)) {
      return const SizedBox.shrink();
    }
    final saved = _saved;
    final theme = Theme.of(context);
    final draft = saved?.artDrafts.singleOrNull;
    final track = PetMood.values
        .where((m) => m.name == draft?.target)
        .firstOrNull;
    final endpoint = saved == null ? null : Uri.tryParse(saved.baseUrl)?.host;
    final title = draft?.animated == true
        ? '${track?.label ?? '工作'}動畫'
        : '靜態頭像';
    return Card.outlined(
      margin: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (_notice case final notice?)
              Text(notice)
            else if (_failed)
              TextButton(
                onPressed: () {
                  setState(() => _failed = false);
                  _load(api);
                },
                child: const Text('無法讀取提案，點此重試'),
              )
            else if (saved == null || draft == null)
              const LinearProgressIndicator()
            else ...[
              Text('要產生$title嗎？', style: theme.textTheme.titleMedium),
              const SizedBox(height: 6),
              Text(draft.prompt),
              const SizedBox(height: 8),
              Text(
                [
                  if (draft.animated)
                    '動作：${draft.action == 'spin'
                        ? '轉圈'
                        : draft.action == 'working'
                        ? '工作'
                        : '依描述'}，一次產生 8 格。',
                  '${_model ?? '待選模型'} · ${endpoint ?? '已儲存的服務'}',
                  '只送描述、模型及必要分格指示，不上傳原圖。產生可能收費，取消也可能計費。可先預覽再套用。',
                ].join('\n'),
                style: theme.textTheme.bodySmall,
              ),
              const SizedBox(height: 8),
              Wrap(
                spacing: 8,
                children: [
                  if (_model != null)
                    FilledButton(
                      onPressed: _open ? null : () => _review(generate: true),
                      child: const Text('確認產生'),
                    ),
                  TextButton(
                    onPressed: _open ? null : () => _review(generate: false),
                    child: Text(_model == null ? '填入生圖模型' : '修改提案'),
                  ),
                ],
              ),
            ],
          ],
        ),
      ),
    );
  }
}
