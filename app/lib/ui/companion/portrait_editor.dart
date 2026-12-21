import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:file_selector/file_selector.dart';
import 'package:flutter/material.dart';
import 'package:image_picker/image_picker.dart';

import '../../app_state.dart';
import '../../data/companion.dart';
import '../files/file_export.dart';
import 'animation_draft.dart';
import 'image_failure.dart';
import 'pet_sprite.dart';

/// Only the normalized pixels are written to the bridge, and only on Save.
/// Neither the original file name nor EXIF data enter the settings request.
class PortraitDraft implements AvatarDraft {
  PortraitDraft._(this.preview, this.width, this.height, this.rgba);
  @override
  final Uint8List preview;

  @override
  String get setting => 'portrait';

  final int width;
  final int height;
  final String rgba;
  static const maxBytes = 8 * 1024 * 1024;

  @override
  Map<String, dynamic> toJson() => {'width': width, 'height': height, 'rgba': rgba};

  static Future<PortraitDraft> decode(Uint8List bytes) async {
    if (bytes.isEmpty || bytes.length > maxBytes) throw const FormatException();
    final buffer = await ui.ImmutableBuffer.fromUint8List(bytes);
    ui.ImageDescriptor? descriptor;
    ui.Codec? codec;
    ui.Image? image;
    try {
      descriptor = await ui.ImageDescriptor.encoded(buffer);
      final width = descriptor.width, height = descriptor.height;
      if (width < 1 || height < 1 || width > 8192 || height > 8192 || width * height > 24000000) {
        throw const FormatException();
      }
      final scale = math.min(1.0, 512 / math.max(width, height));
      codec = await descriptor.instantiateCodec(
        targetWidth: math.max(1, (width * scale).round()),
        targetHeight: math.max(1, (height * scale).round()),
      );
      image = (await codec.getNextFrame()).image;
      if (image.width > 512 || image.height > 512) throw const FormatException();
      final png = await image.toByteData(format: ui.ImageByteFormat.png);
      final raw = await image.toByteData(format: ui.ImageByteFormat.rawStraightRgba);
      if (png == null || raw == null) throw const FormatException();
      return PortraitDraft._(
        Uint8List.sublistView(png),
        image.width,
        image.height,
        base64Encode(Uint8List.sublistView(raw)),
      );
    } finally {
      image?.dispose();
      codec?.dispose();
      descriptor?.dispose();
      buffer.dispose();
    }
  }
}

const _styles = <String, (String, String)>{
  defaultCompanionName: (defaultCompanionName, orchestratorPersonality),
  '程式搭檔': ('阿碼', '像一起寫程式的搭檔。先說結論，再給可重現的步驟；分清實測和推測，發現矛盾就直接指出。'),
  '創意夥伴': ('小光', '像好奇又有想像力的創作夥伴。用具體畫面舉例，提出不同方向，最後說明你最喜歡哪一個及理由。'),
};

class PortraitEditor extends StatefulWidget {
  const PortraitEditor({
    super.key,
    required this.api,
    required this.name,
    required this.personality,
    required this.personaPreset,
    required this.onPresetChanged,
    required this.petId,
    required this.draft,
    required this.onChanged,
  });

  final CompanionApi api;
  final TextEditingController name;
  final TextEditingController personality;
  final String? personaPreset;
  final ValueChanged<String?> onPresetChanged;
  final String? petId;
  final AvatarDraft? draft;
  final void Function(String? petId, AvatarDraft? draft) onChanged;

  @override
  State<PortraitEditor> createState() => _PortraitEditorState();
}

class _PortraitEditorState extends State<PortraitEditor> {
  bool _picking = false;
  (String, String, String?)? _original;

  void _preset((String, String, String?) preset) {
    _original ??= (widget.name.text, widget.personality.text, widget.personaPreset);
    widget.name.text = preset.$1;
    widget.personality.text = preset.$2;
    widget.onPresetChanged(preset.$3);
    setState(() {});
  }

  Future<void> _choose() async {
    setState(() => _picking = true);
    try {
      final file = await ImagePicker().pickImage(source: ImageSource.gallery, requestFullMetadata: false);
      if (!mounted || file == null) return;
      if (await file.length() > PortraitDraft.maxBytes) throw const FormatException();
      final draft = await PortraitDraft.decode(await file.readAsBytes());
      if (mounted) widget.onChanged(null, draft);
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(const SnackBar(content: Text('無法讀取圖片，請確認相簿權限或改用 8 MiB、2400 萬像素以內的圖片。')));
      }
    } finally {
      if (mounted) setState(() => _picking = false);
    }
  }

  ImageProvider? get _base {
    final draft = widget.draft;
    if (draft is AnimationDraft) return MemoryImage(draft.preview);
    final id = widget.petId;
    if (id != null && !isSavedPortrait(id)) return petProvider(widget.api, id);
    return null;
  }

  Future<void> _generate(CompanionInfo info, {bool animated = false, ArtDraft? suggestion}) async {
    final draft = await showDialog<AvatarDraft>(
      context: context,
      builder: (_) => _GeneratePortrait(
        api: widget.api,
        saved: info,
        animated: animated,
        suggestion: suggestion,
        base: animated ? _base : null,
      ),
    );
    if (mounted && draft != null) widget.onChanged(null, draft);
  }

  Future<void> _import() async {
    final base = _base;
    final choice = await showDialog<String>(
      context: context,
      builder: (ctx) => SimpleDialog(
        title: const Text('匯入動畫'),
        children: [
          const Padding(
            padding: EdgeInsets.symmetric(horizontal: 24, vertical: 8),
            child: Text('靜態 PNG 或 WebP。完整圖集（16 MiB 以內）寬 1536、高 1872／2288／2496 px。工作動作（8 MiB 以內）用 4 欄 × 2 列，從左到右共 8 格。'),
          ),
          for (final option in [
            ('atlas', '完整圖集'),
            if (base != null) ('append', '保留目前頭像，只換工作動作'),
            ('grid', '用 8 格動作建立新頭像'),
          ])
            SimpleDialogOption(onPressed: () => Navigator.pop(ctx, option.$1), child: Text(option.$2)),
        ],
      ),
    );
    if (!mounted || choice == null) return;
    setState(() => _picking = true);
    try {
      final file = await openFile(
        acceptedTypeGroups: const [
          XTypeGroup(
            label: 'PNG / WebP',
            extensions: ['png', 'webp'],
            mimeTypes: ['image/png', 'image/webp'],
            uniformTypeIdentifiers: ['public.png', 'org.webmproject.webp'],
          ),
        ],
      );
      if (!mounted || file == null) return;
      final limit = choice == 'atlas' ? AnimationDraft.maxAtlasBytes : AnimationDraft.maxGridBytes;
      if (await file.length() > limit) throw const FormatException();
      final draft = await AnimationDraft.decode(
        await file.readAsBytes(),
        grid: choice != 'atlas',
        preserve: choice == 'append' ? base : null,
      );
      if (mounted) await _preview(draft);
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(const SnackBar(content: Text('無法匯入。請確認格式、尺寸、檔案大小與每格都有圖案，保留原頭像時也需能載入原圖集。')));
      }
    } finally {
      if (mounted) setState(() => _picking = false);
    }
  }

  Future<void> _preview(AnimationDraft? draft) async {
    final selected = await showDialog<AnimationDraft>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, update) => AlertDialog(
          title: const Text('動作預覽'),
          scrollable: true,
          content: SizedBox(
            width: 320,
            child: PetSprite(
              petId: draft == null ? widget.petId : null,
              preview: draft?.preview,
              size: 150,
              controls: true,
              mood: PetMood.working,
              frameMs: draft?.frameMs,
              playOnIdle: draft?.playOnIdle,
              onPlayOnIdleChanged: draft == null
                  ? null
                  : (enabled) => update(() => draft = draft!.withPlayOnIdle(enabled)),
              onFrameMsChanged: draft == null ? null : (ms) => update(() => draft = draft!.withFrameMs(ms)),
            ),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx), child: Text(draft == null ? '關閉' : '取消')),
            if (draft != null) FilledButton(onPressed: () => Navigator.pop(ctx, draft), child: const Text('使用動畫')),
          ],
        ),
      ),
    );
    if (mounted && selected != null) widget.onChanged(null, selected);
  }

  @override
  Widget build(BuildContext context) {
    final info = widget.api.info;
    final savedId = info?.petId;
    final custom = isSavedPortrait(savedId);
    final savedAnimation = isSavedAnimation(savedId);
    final animations = info?.supportsAnimations ?? false;
    final pets = info?.pets ?? const <CompanionPet>[];
    final draft = widget.draft;
    final id = widget.petId;
    final supported = info?.json['supportsPortraits'] == true;
    final den = info?.json['provider'] == 'den';
    final canGenerate = info != null && info.enabled && info.configured && !den;
    final canAnimate = canGenerate && info.json['paused'] != true;
    final textStyle = Theme.of(context).textTheme.bodySmall;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Wrap(
          spacing: 6,
          runSpacing: 4,
          children: [
            for (final style in _styles.entries)
              ActionChip(label: Text(style.key), onPressed: () => _preset((
                style.value.$1, style.value.$2, style.key == defaultCompanionName ? orchestratorPreset : null,
              ))),
            if (_original case final previous?)
              ActionChip(
                avatar: const Icon(Icons.undo_rounded, size: 18),
                label: const Text('復原'),
                onPressed: () {
                  _preset(previous);
                  setState(() => _original = null);
                },
              ),
          ],
        ),
        Text('範本會填入名字和個性，可自行修改。儲存後從下一輪回覆套用，不會清除記憶。', style: textStyle),
        const SizedBox(height: 14),
        Row(
          children: [
            if (draft is PortraitDraft)
              Image.memory(draft.preview, width: 64, height: 64, fit: BoxFit.contain, semanticLabel: '新頭像預覽')
            else
              PetSprite(
                petId: id,
                preview: draft?.preview,
                mood: draft != null ? PetMood.working : PetMood.idle,
                frameMs: draft is AnimationDraft ? draft.frameMs : null,
              ),
            const SizedBox(width: 12),
            Expanded(
              child: DropdownButtonFormField<String>(
                key: ValueKey(draft ?? id ?? ''),
                isExpanded: true,
                initialValue: draft != null ? ':draft' : id ?? ':default',
                decoration: const InputDecoration(labelText: '夥伴頭像'),
                items: [
                  const DropdownMenuItem(value: ':default', child: Text('預設頭像')),
                  if (draft != null)
                    DropdownMenuItem(value: ':draft', child: Text(draft is AnimationDraft ? '新動畫（待儲存）' : '新頭像（待儲存）')),
                  if (savedAnimation && !pets.any((p) => p.id == savedId))
                    DropdownMenuItem(value: savedId, child: const Text('已儲存的動態頭像')),
                  if (custom) DropdownMenuItem(value: savedId, child: const Text('已儲存的靜態頭像')),
                  for (final p in pets)
                    DropdownMenuItem(
                      value: p.id,
                      child: Text(p.displayName, overflow: TextOverflow.ellipsis),
                    ),
                  if (id != null && !((custom || savedAnimation) && id == savedId) && !pets.any((p) => p.id == id))
                    DropdownMenuItem(value: id, child: const Text('目前頭像（未載入）')),
                ],
                onChanged: _picking
                    ? null
                    : (v) {
                        if (v != null && v != ':draft') widget.onChanged(v == ':default' ? null : v, null);
                      },
              ),
            ),
          ],
        ),
        if (supported) ...[
          const SizedBox(height: 8),
          Wrap(
            spacing: 8,
            runSpacing: 4,
            children: [
              OutlinedButton.icon(
                onPressed: _picking ? null : _choose,
                icon: const Icon(Icons.photo_library_outlined, size: 18),
                label: Text(_picking ? '讀取中…' : '選擇圖片'),
              ),
              OutlinedButton.icon(
                onPressed: _picking || !canGenerate ? null : () => _generate(info),
                icon: const Icon(Icons.auto_awesome_outlined, size: 18),
                label: const Text('AI 生圖'),
              ),
            ],
          ),
          if (draft is PortraitDraft) Text('儲存設定後才會套用；保留比例與透明度，最長邊 512 px。', style: textStyle),
          if (custom && (draft != null || id != savedId)) Text('儲存後會清除原本的靜態頭像。', style: textStyle),
          if (!canGenerate) Text(den ? 'Den 不支援生圖。仍可自行選圖。' : '先儲存支援生圖的 API 連線並啟用夥伴。', style: textStyle),
        ] else
          Text('更新 bridge 即可選擇靜態圖片或產生新頭像。', style: textStyle),
        Wrap(
          spacing: 8,
          runSpacing: 4,
          children: [
            if (animations) ...[
              OutlinedButton.icon(
                onPressed: _picking ? null : _import,
                icon: const Icon(Icons.file_open_outlined, size: 18),
                label: const Text('匯入動畫'),
              ),
              OutlinedButton.icon(
                onPressed: _picking || !canAnimate ? null : () => _generate(info, animated: true),
                icon: const Icon(Icons.movie_filter_outlined, size: 18),
                label: const Text('AI 逐格動畫'),
              ),
            ],
            if (savedAnimation)
              TextButton.icon(
                onPressed: _picking
                    ? null
                    : () => showFileExport(context, path: 'codeaw-animation.png', companionPetId: savedId),
                icon: const Icon(Icons.download_outlined, size: 18),
                label: const Text('匯出原動畫'),
              ),
            if (_base != null)
              TextButton.icon(
                onPressed: _picking ? null : () => _preview(draft is AnimationDraft ? draft : null),
                icon: const Icon(Icons.play_circle_outline, size: 18),
                label: const Text('預覽動作'),
              ),
          ],
        ),
        if (animations && info?.json['paused'] == true) Text('夥伴已暫停。恢復後才能產生動畫，仍可從檔案匯入。', style: textStyle),
        if (draft is AnimationDraft) Text('按下「儲存」才會把動畫像素傳到電腦並套用，不會變更 Codex 寵物。', style: textStyle),
        if (savedAnimation && (draft != null || id != savedId)) Text('儲存後會清除原本的動態頭像。', style: textStyle),
        if (animations && info != null && info.artDrafts.isNotEmpty) ...[
          const SizedBox(height: 8),
          Text('聊天中的繪圖提案', style: Theme.of(context).textTheme.titleSmall),
          Text('點選後可先修改描述。只有按下產生才會送出。', style: textStyle),
          for (final suggestion in info.artDrafts)
            ListTile(
              contentPadding: EdgeInsets.zero,
              title: Text(suggestion.animated ? '逐格動畫' : '靜態頭像'),
              subtitle: Text(suggestion.prompt, maxLines: 2, overflow: TextOverflow.ellipsis),
              trailing: const Icon(Icons.edit_outlined),
              onTap: _picking || !canGenerate || (suggestion.animated && !canAnimate)
                  ? null
                  : () => _generate(info, animated: suggestion.animated, suggestion: suggestion),
            ),
        ],
        if (pets.isEmpty) Text('動態頭像可使用電腦 ~/.codex/pets 裡的 Codex 寵物。', style: textStyle),
      ],
    );
  }
}

/// The approval card already displayed the exact prompt, model, destination and
/// cost warning. Only its affirmative button sets [generate]; replay never does.
Future<bool> showChatArtReview(
  BuildContext context, {
  required CompanionApi api,
  required CompanionInfo saved,
  required String sessionId,
  required String? model,
  required bool generate,
}) async {
  final suggestion = saved.artDrafts.single;
  final pet = saved.petId;
  final applied = await showDialog<AvatarDraft>(
    context: context,
    barrierDismissible: false,
    builder: (_) => _GeneratePortrait(
      api: api,
      saved: saved,
      animated: suggestion.animated,
      suggestion: suggestion,
      base: suggestion.animated && pet != null && !isSavedPortrait(pet) ? petProvider(api, pet) : null,
      initialModel: model,
      generate: generate,
      review: {
        'draftId': suggestion.id,
        'sessionId': sessionId,
        'expectedPetId': pet,
        'expectedProvider': saved.json['provider'],
      },
    ),
  );
  return applied != null;
}

class _GeneratePortrait extends StatefulWidget {
  const _GeneratePortrait({
    required this.api,
    required this.saved,
    required this.animated,
    this.suggestion,
    this.base,
    this.review,
    this.initialModel,
    this.generate = false,
  });

  final bool animated;
  final bool generate;
  final String? initialModel;
  final Map<String, dynamic>? review;
  final ArtDraft? suggestion;
  final ImageProvider? base;
  final CompanionApi api;
  final CompanionInfo saved;

  @override
  State<_GeneratePortrait> createState() => _GeneratePortraitState();
}

class _GeneratePortraitState extends State<_GeneratePortrait> {
  final _model = TextEditingController();
  final _previewKey = GlobalKey();
  final _prompt = TextEditingController();
  String? _pending;
  String? _error;
  AvatarDraft? _preview;
  static const _actions = {'working': '工作', 'spin': '轉圈', 'custom': '自訂動作'};
  String _action = 'working';
  PetMood get _target =>
      PetMood.values
          .where((m) => m != PetMood.look && m != PetMood.thinking && m.name == widget.suggestion?.target)
          .firstOrNull ??
      PetMood.working;
  bool _saving = false;
  bool get _chat => widget.review != null;
  bool _preserve = false;
  List<String> _suggestions = const [];

  @override
  void initState() {
    super.initState();
    _model.text = widget.initialModel ?? widget.saved.imageModel ?? '';
    _prompt.text = widget.suggestion?.prompt ?? '';
    if (_actions.containsKey(widget.suggestion?.action)) _action = widget.suggestion!.action;
    _preserve = widget.base != null;
    if (widget.generate && _chat) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && identical(AppScope.read(context).companion, widget.api)) _submit();
      });
    }
    unawaited(
      widget.api.portraitModels(widget.saved).then((models) {
        if (mounted && models.isNotEmpty) {
          setState(() {
            _suggestions = models;
            if ((_chat || widget.saved.supportsImageTool) && _model.text.isEmpty && !widget.generate) {
              _model.text = models.first;
            }
          });
        }
      }),
    );
  }

  // Keep a successful generation in memory after a local merge failure.
  // Rebuilding the preview never submits the paid request a second time.
  Uint8List? _retryGrid;

  Future<void> _submit({bool retry = false}) async {
    if (_saving || _pending != null || (retry && _retryGrid == null)) return;
    if (_chat && !identical(AppScope.read(context).companion, widget.api)) {
      setState(() => _error = '連線已切換，請返回聊天重新確認。');
      return;
    }
    if (!retry && (_model.text.trim().isEmpty || _prompt.text.trim().isEmpty)) {
      setState(() => _error = '請填入模型和圖片描述。');
      return;
    }
    FocusScope.of(context).unfocus();
    final id = DateTime.now().microsecondsSinceEpoch.toString();
    Uint8List? bytes = retry ? _retryGrid : null;
    var received = retry;
    setState(() {
      _pending = id;
      _error = null;
      _retryGrid = null;
      _preview = null;
    });
    try {
      if (!retry) {
        final image = widget.animated
            ? await widget.api.generateAnimation(
                id: id,
                model: _model.text.trim(),
                prompt: _prompt.text.trim(),
                action: _action,
                saved: widget.saved,
                review: widget.review,
              )
            : await widget.api.generatePortrait(
                id: id,
                model: _model.text.trim(),
                prompt: _prompt.text.trim(),
                expectedBaseUrl: widget.saved.baseUrl,
                review: widget.review,
              );
        if (!mounted || _pending != id) return;
        received = true;
        bytes = base64Decode(image);
      }
      if (bytes == null) return;
      final preview = widget.animated
          ? await AnimationDraft.decode(
              bytes,
              grid: true,
              preserve: _preserve ? widget.base : null,
              target: _target,
              frameMs: _preserve ? widget.saved.animationFrameMs : 125,
              playOnIdle: _preserve && _target != PetMood.working && widget.saved.animationPlayOnIdle,
            )
          : await PortraitDraft.decode(bytes);
      if (mounted && _pending == id) {
        setState(() => _preview = preview);
        WidgetsBinding.instance.addPostFrameCallback((_) {
          final target = _previewKey.currentContext;
          if (target != null) unawaited(Scrollable.ensureVisible(target));
        });
      }
    } catch (error) {
      if (mounted && _pending == id) {
        setState(() {
          if (error is AnimationBaseException) _retryGrid = bytes;
          _error = imageFailureMessage(error, animated: widget.animated, received: received);
        });
      }
    } finally {
      if (mounted && _pending == id) setState(() => _pending = null);
    }
  }

  Future<void> _applyInChat() async {
    final preview = _preview;
    if (preview == null ||
        _pending != null ||
        _saving ||
        !_chat ||
        !identical(AppScope.read(context).companion, widget.api)) {
      return;
    }
    final previous = widget.saved.petId;
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      // Apply only these reviewed pixels. Never copy a cached settings form
      // over the provider, persona, credentials, schedules or another editor.
      await widget.api.configure({
        preview.setting: preview.toJson(),
        'artReview': widget.review,
        if (isSavedAnimation(previous)) 'replaceAnimationId': previous,
      });
      if (mounted) Navigator.pop(context, preview);
    } catch (_) {
      if (mounted) {
        setState(() {
          _saving = false;
          _error = '無法確認儲存結果。請檢查連線、提案是否過期或頭像是否已變更。不要重複生圖。';
        });
      }
    }
  }

  void _cancel() {
    final id = _pending;
    _pending = null;
    if (id != null) unawaited(widget.api.cancelPortrait(id));
  }

  @override
  void dispose() {
    _cancel();
    _model.dispose();
    _prompt.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final pending = _pending != null || _saving;
    final animated = widget.animated;
    final preview = _preview;
    final uri = Uri.tryParse(widget.saved.baseUrl);
    final destination = uri != null && uri.hasAuthority ? uri.host : '已儲存的服務';
    return AlertDialog(
      title: Text(animated ? '產生逐格動畫' : '產生靜態頭像'),
      insetPadding: const EdgeInsets.symmetric(horizontal: 18, vertical: 20),
      scrollable: true,
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            animated
                ? '使用儲存的 $destination 連線，送出下方的模型、描述及分格動作指示。一次產生一張 4 × 2 圖片，套用到${_target.label}動作。每次產生可能收費，取消也可能已計費。'
                : '使用儲存的 $destination 連線，只送出下方的模型與描述，不含聊天、記憶或照片。每次產生可能收費，取消也可能已計費。',
          ),
          if (animated) ...[
            if (_chat)
              Text('夥伴已選擇：${_actions[_action]} → ${_target.label}')
            else
              DropdownButtonFormField<String>(
                initialValue: _action,
                decoration: const InputDecoration(labelText: '工作時的動作'),
                items: [for (final a in _actions.entries) DropdownMenuItem(value: a.key, child: Text(a.value))],
                onChanged: pending
                    ? null
                    : (value) => setState(() {
                        _action = value ?? 'working';
                        _preview = null;
                      }),
              ),
            if (widget.base != null && !_chat)
              CheckboxListTile(
                contentPadding: EdgeInsets.zero,
                title: Text('保留原圖集，只換${_target.label}動作'),
                value: _preserve,
                onChanged: pending
                    ? null
                    : (value) => setState(() {
                        _preserve = value == true;
                        _preview = null;
                      }),
              ),
            Text(_preserve ? '保留其餘動作，原圖不會傳給生圖服務。' : '其他動作會以第一格在本機製作。套用前請逐格確認位置與背景。'),
          ],
          TextField(
            controller: _model,
            onChanged: (_) {
              if (_preview != null) setState(() => _preview = null);
            },
            enabled: !pending,
            maxLength: 200,
            decoration: InputDecoration(
              labelText: '生圖模型 ID',
              helperText: _suggestions.isEmpty
                  ? '需要支援 /images/generations 和 base64。'
                  : '候選依模型名稱推測，可手動輸入。需支援 /images/generations 和 base64。',
              helperMaxLines: 4,
              suffixIcon: _suggestions.isEmpty
                  ? null
                  : PopupMenuButton<String>(
                      enabled: !pending,
                      tooltip: '選擇生圖模型',
                      icon: const Icon(Icons.arrow_drop_down),
                      onSelected: (id) => setState(() {
                        _model.text = id;
                        _preview = null;
                      }),
                      itemBuilder: (_) => [for (final id in _suggestions) PopupMenuItem(value: id, child: Text(id))],
                    ),
            ),
          ),
          TextField(
            controller: _prompt,
            onChanged: (_) {
              if (_preview != null) setState(() => _preview = null);
            },
            enabled: !pending,
            minLines: 2,
            maxLines: 6,
            maxLength: 1500,
            decoration: InputDecoration(
              labelText: '圖片描述',
              hintText: animated ? '例如：戴薄荷綠圍巾的小黑貓，雙手輪流敲鍵盤' : '例如：薄荷綠圍巾的小黑貓，方形頭像，淺色背景',
            ),
          ),
          if (pending) const LinearProgressIndicator(),
          if (_error != null) Text(_error!, style: TextStyle(color: Theme.of(context).colorScheme.error)),
          if (_retryGrid != null)
            TextButton(onPressed: pending ? null : () => _submit(retry: true), child: const Text('沿用剛才的圖片重做預覽（不再生圖）')),
          if (preview is AnimationDraft)
            PetSprite(
              key: _previewKey,
              preview: preview.preview,
              controls: true,
              size: 148,
              mood: _target,
              frameMs: preview.frameMs,
              playOnIdle: preview.playOnIdle,
              onPlayOnIdleChanged: _target != PetMood.working
                  ? null
                  : (enabled) => setState(() => _preview = preview.withPlayOnIdle(enabled)),
              onFrameMsChanged: _target != PetMood.working
                  ? null
                  : (ms) => setState(() => _preview = preview.withFrameMs(ms)),
            )
          else if (preview != null)
            Center(
              child: Image.memory(preview.preview, width: 152, height: 152, fit: BoxFit.contain, semanticLabel: '生成預覽'),
            ),
          if (_chat && preview != null && isSavedAnimation(widget.saved.petId)) ...[
            const Text('取代後電腦會刪除舊動畫。需要備份請先匯出。'),
            TextButton(
              onPressed: pending
                  ? null
                  : () => showFileExport(context, path: 'codeaw-animation.png', companionPetId: widget.saved.petId),
              child: const Text('先匯出舊動畫'),
            ),
          ] else if (_chat && preview != null && isSavedPortrait(widget.saved.petId))
            const Text('儲存將取代並刪除原本的靜態頭像。'),
        ],
      ),
      actions: [
        TextButton(
          onPressed: _saving
              ? null
              : () {
                  _cancel();
                  Navigator.pop(context);
                },
          child: const Text('取消'),
        ),
        OutlinedButton(
          onPressed: pending ? null : _submit,
          child: Text(
            animated
                ? _preview == null && _retryGrid == null
                      ? '產生 8 格'
                      : '重新產生 8 格'
                : _preview == null
                ? '產生一張'
                : '再產生一張',
          ),
        ),
        if (_preview != null)
          FilledButton(
            onPressed: pending
                ? null
                : _chat
                ? _applyInChat
                : () => Navigator.pop(context, _preview),
            child: Text(
              _chat
                  ? isSavedAnimation(widget.saved.petId) || isSavedPortrait(widget.saved.petId)
                        ? '取代並儲存'
                        : '套用並儲存'
                  : animated
                  ? '使用動畫'
                  : '使用這張',
            ),
          ),
      ],
    );
  }
}
