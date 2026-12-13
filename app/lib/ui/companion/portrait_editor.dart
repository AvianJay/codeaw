import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:image_picker/image_picker.dart';

import '../../data/companion.dart';
import 'pet_sprite.dart';

/// Only the normalized pixels are written to the bridge, and only on Save.
/// Neither the original file name nor EXIF data enter the settings request.
class PortraitDraft {
  PortraitDraft._(this.preview, this.width, this.height, this.rgba);
  final Uint8List preview;
  final int width;
  final int height;
  final String rgba;
  static const maxBytes = 8 * 1024 * 1024;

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
  '暖心貓咪': ('喵喵', '一隻溫暖、貼心又有點愛撒嬌的貓咪助理。說話簡短自然，像朋友傳訊息，偶爾用「喵」結尾，但做事認真可靠。'),
  '程式搭檔': ('阿碼', '像一起寫程式的搭檔。先說結論，再給可重現的步驟；分清實測和推測，發現矛盾就直接指出。'),
  '創意夥伴': ('小光', '像好奇又有想像力的創作夥伴。用具體畫面舉例，提出不同方向，最後說明你最喜歡哪一個及理由。'),
};

class PortraitEditor extends StatefulWidget {
  const PortraitEditor({
    super.key,
    required this.api,
    required this.name,
    required this.personality,
    required this.petId,
    required this.draft,
    required this.onChanged,
  });

  final CompanionApi api;
  final TextEditingController name;
  final TextEditingController personality;
  final String? petId;
  final PortraitDraft? draft;
  final void Function(String? petId, PortraitDraft? draft) onChanged;

  @override
  State<PortraitEditor> createState() => _PortraitEditorState();
}

class _PortraitEditorState extends State<PortraitEditor> {
  bool _picking = false;
  (String, String)? _original;

  void _preset((String, String) preset) {
    _original ??= (widget.name.text, widget.personality.text);
    widget.name.text = preset.$1;
    widget.personality.text = preset.$2;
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

  Future<void> _generate(CompanionInfo info) async {
    final draft = await showDialog<PortraitDraft>(
      context: context,
      builder: (_) => _GeneratePortrait(api: widget.api, saved: info),
    );
    if (mounted && draft != null) widget.onChanged(null, draft);
  }

  @override
  Widget build(BuildContext context) {
    final info = widget.api.info;
    final savedId = info?.petId;
    final custom = isSavedPortrait(savedId);
    final pets = info?.pets ?? const <CompanionPet>[];
    final draft = widget.draft;
    final id = widget.petId;
    final supported = info?.json['supportsPortraits'] == true;
    final den = info?.json['provider'] == 'den';
    final canGenerate = info != null && info.enabled && info.configured && !den;
    final textStyle = Theme.of(context).textTheme.bodySmall;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Wrap(
          spacing: 6,
          runSpacing: 4,
          children: [
            for (final style in _styles.entries)
              ActionChip(label: Text(style.key), onPressed: () => _preset(style.value)),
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
            if (draft != null)
              Image.memory(draft.preview, width: 64, height: 64, fit: BoxFit.contain, semanticLabel: '新頭像預覽')
            else
              PetSprite(petId: id, size: 64),
            const SizedBox(width: 12),
            Expanded(
              child: DropdownButtonFormField<String>(
                key: ValueKey(draft ?? id ?? ''),
                isExpanded: true,
                initialValue: draft != null ? ':draft' : id ?? ':cat',
                decoration: const InputDecoration(labelText: '夥伴頭像'),
                items: [
                  const DropdownMenuItem(value: ':cat', child: Text('預設貓咪')),
                  if (draft != null) const DropdownMenuItem(value: ':draft', child: Text('新頭像（待儲存）')),
                  if (custom) DropdownMenuItem(value: savedId, child: const Text('已儲存的靜態頭像')),
                  for (final p in pets)
                    DropdownMenuItem(
                      value: p.id,
                      child: Text(p.displayName, overflow: TextOverflow.ellipsis),
                    ),
                  if (id != null && !(custom && id == savedId) && !pets.any((p) => p.id == id))
                    DropdownMenuItem(value: id, child: const Text('目前頭像（未載入）')),
                ],
                onChanged: _picking
                    ? null
                    : (v) {
                        if (v != null && v != ':draft') widget.onChanged(v == ':cat' ? null : v, null);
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
          if (draft != null) Text('儲存設定後才會套用；保留比例與透明度，最長邊 512 px。', style: textStyle),
          if (custom && (draft != null || id != savedId)) Text('儲存後會清除原本的靜態頭像。', style: textStyle),
          if (!canGenerate) Text(den ? 'Den 不支援生圖。仍可自行選圖。' : '先儲存支援生圖的 API 連線並啟用夥伴。', style: textStyle),
        ] else
          Text('更新 bridge 即可選擇靜態圖片或產生新頭像。', style: textStyle),
        if (pets.isEmpty) Text('動態頭像可使用電腦 ~/.codex/pets 裡的 Codex 寵物。', style: textStyle),
      ],
    );
  }
}

class _GeneratePortrait extends StatefulWidget {
  const _GeneratePortrait({required this.api, required this.saved});
  final CompanionApi api;
  final CompanionInfo saved;

  @override
  State<_GeneratePortrait> createState() => _GeneratePortraitState();
}

class _GeneratePortraitState extends State<_GeneratePortrait> {
  final _model = TextEditingController();
  final _prompt = TextEditingController();
  String? _pending;
  String? _error;
  PortraitDraft? _preview;
  List<String> _suggestions = const [];

  @override
  void initState() {
    super.initState();
    unawaited(
      widget.api.portraitModels(widget.saved).then((models) {
        if (mounted && models.isNotEmpty) setState(() => _suggestions = models);
      }),
    );
  }

  Future<void> _submit() async {
    if (_pending != null || _model.text.trim().isEmpty || _prompt.text.trim().isEmpty) {
      setState(() => _error = '請填入模型和圖片描述。');
      return;
    }
    final id = DateTime.now().microsecondsSinceEpoch.toString();
    setState(() {
      _pending = id;
      _error = null;
    });
    try {
      final image = await widget.api.generatePortrait(
        id: id,
        model: _model.text.trim(),
        prompt: _prompt.text.trim(),
        expectedBaseUrl: widget.saved.baseUrl,
      );
      if (!mounted || _pending != id) return;
      final preview = await PortraitDraft.decode(base64Decode(image));
      if (mounted && _pending == id) setState(() => _preview = preview);
    } catch (_) {
      if (mounted && _pending == id) setState(() => _error = '無法產生圖片。請確認已儲存的端點、模型及 base64 圖片支援。');
    } finally {
      if (mounted && _pending == id) setState(() => _pending = null);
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
    final pending = _pending != null;
    final uri = Uri.tryParse(widget.saved.baseUrl);
    final destination = uri != null && uri.hasAuthority ? uri.host : '已儲存的服務';
    return AlertDialog(
      title: const Text('產生靜態頭像'),
      scrollable: true,
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('使用儲存的 $destination 連線，只送出下方的模型與描述，不含聊天、記憶或照片。每次產生可能收費，取消也可能已計費。'),
          TextField(
            controller: _model,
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
                      onSelected: (id) => _model.text = id,
                      itemBuilder: (_) => [for (final id in _suggestions) PopupMenuItem(value: id, child: Text(id))],
                    ),
            ),
          ),
          TextField(
            controller: _prompt,
            enabled: !pending,
            minLines: 2,
            maxLines: 6,
            maxLength: 1500,
            decoration: const InputDecoration(labelText: '圖片描述', hintText: '例如：薄荷綠圍巾的小黑貓，方形頭像，淺色背景'),
          ),
          if (pending) const LinearProgressIndicator(),
          if (_error != null) Text(_error!, style: TextStyle(color: Theme.of(context).colorScheme.error)),
          if (_preview != null)
            Center(
              child: Image.memory(
                _preview!.preview,
                width: 152,
                height: 152,
                fit: BoxFit.contain,
                semanticLabel: '生成預覽',
              ),
            ),
        ],
      ),
      actions: [
        TextButton(
          onPressed: () {
            _cancel();
            Navigator.pop(context);
          },
          child: const Text('取消'),
        ),
        OutlinedButton(onPressed: pending ? null : _submit, child: Text(_preview == null ? '產生一張' : '再產生一張')),
        if (_preview != null)
          FilledButton(onPressed: pending ? null : () => Navigator.pop(context, _preview), child: const Text('使用這張')),
      ],
    );
  }
}
