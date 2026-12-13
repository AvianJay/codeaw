import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../data/companion.dart';
import '../common/adaptive.dart';
import '../common/error_text.dart';

// Logical Markdown documents, backed by the same settings as the quick fields
// and character presets. Helper text isn't part of the document or the prompt.
enum PersonaFile {
  identity('IDENTITY.md', '我是誰', Icons.badge_outlined, '夥伴怎麼介紹自己？可以在聊天裡一起決定名字、角色、給人的感覺和招牌表情。', [
    'name',
    'character',
    'vibe',
    'emoji',
  ]),
  soul('SOUL.md', '個性', Icons.favorite_border_rounded, '描述夥伴的個性、重視的事，以及你希望它怎麼陪你。這裡不會變更工具權限。', ['personality']),
  style('STYLE.md', '說話方式', Icons.chat_bubble_outline_rounded, '設定語言、用詞、回答長度與排版。可以直接寫一兩句想聽到的回覆當作範例。', [
    'language',
    'style',
  ]);

  const PersonaFile(this.filename, this.label, this.icon, this.note, this.fields);
  final String filename;
  final String label;
  final IconData icon;
  final String note;
  final List<String> fields;

  String markdown(Map<String, dynamic> persona) {
    final lines = <String>[];
    for (final field in fields) {
      final text = persona[field] as String? ?? '';
      if (_body(field)) {
        if (lines.isNotEmpty) lines.add('');
        lines.add(text);
      } else {
        lines.add('- **${_fields[field]!.$1}:** $text');
      }
    }
    return lines.join('\n');
  }
}

const _fields = <String, (String, String, int)>{
  'name': ('Name', '名字', 40),
  'character': ('Character', '角色', 240),
  'vibe': ('Vibe', '氣質', 160),
  'emoji': ('Emoji', '招牌表情', 24),
  'personality': ('Personality', '個性', 4000),
  'language': ('Language', '語言', 40),
  'style': ('Style', '回覆風格', 1200),
};

bool _body(String field) => field == 'personality' || field == 'style';

String personaChanges(Map input) => [
  for (final key in _fields.keys)
    if (input[key] case final String text) '${_fields[key]!.$2}：${text.isEmpty ? "（清除）" : text}',
].join('\n');

Future<CompanionInfo?> openPersonaFiles(
  BuildContext context,
  CompanionApi api,
  CompanionInfo base, {
  Map<String, String>? draft,
}) async {
  final selected = await showAdaptiveSheet<PersonaFile>(
    context: context,
    builder: (ctx) => SafeArea(
      child: ListView(
        shrinkWrap: true,
        padding: const EdgeInsets.fromLTRB(12, 4, 12, 16),
        children: [
          const ListTile(title: Text('角色檔案'), subtitle: Text('每次對話都會讀取。你可以直接編輯，或在聊天請夥伴修改。')),
          for (final file in PersonaFile.values)
            ListTile(
              title: Text(file.filename),
              leading: Icon(file.icon),
              subtitle: Text(file.label),
              trailing: const Icon(Icons.chevron_right_rounded),
              onTap: () => Navigator.pop(ctx, file),
            ),
        ],
      ),
    ),
  );
  if (selected == null || !context.mounted) return null;
  return Navigator.of(context).push<CompanionInfo>(
    MaterialPageRoute(
      builder: (_) => _PersonaEditor(api: api, base: base, file: selected, draft: draft),
    ),
  );
}

class _PersonaEditor extends StatefulWidget {
  const _PersonaEditor({required this.api, required this.base, required this.file, this.draft});
  final CompanionApi api;
  final CompanionInfo base;
  final PersonaFile file;
  final Map<String, String>? draft;

  @override
  State<_PersonaEditor> createState() => _PersonaEditorState();
}

class _PersonaEditorState extends State<_PersonaEditor> {
  final _form = GlobalKey<FormState>();
  late final _values = <String, dynamic>{...widget.base.persona, ...?widget.draft};
  bool _editing = false;
  bool _saving = false;

  Future<void> _save() async {
    if (!_form.currentState!.validate()) return;
    final changes = <String, String>{};
    for (final key in widget.file.fields) {
      final text = (_values[key] as String? ?? '').trim();
      if (text != (widget.base.persona[key] ?? '')) changes[key] = text;
    }
    if (changes.isEmpty) {
      Navigator.pop(context);
      return;
    }
    setState(() => _saving = true);
    try {
      final result = await widget.api.configure({'personaRevision': widget.base.personaRevision, 'persona': changes});
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('已儲存，所有夥伴對話從下一輪生效。')));
        Navigator.pop(context, result);
      }
    } catch (e) {
      if (!mounted) return;
      setState(() => _saving = false);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(errorText('$e'))));
    }
  }

  Widget _field(String key) {
    final (label, localized, limit) = _fields[key]!;
    final text = _values[key] as String? ?? '';
    if (_editing) {
      return TextFormField(
        initialValue: text,
        enabled: !_saving,
        decoration: InputDecoration(labelText: '$localized · $label'),
        minLines: _body(key) ? 6 : 1,
        maxLines: _body(key) ? null : 1,
        maxLength: limit,
        onChanged: (value) => _values[key] = value,
        validator: (raw) {
          final v = raw?.trim() ?? '';
          if ((key == 'name' || key == 'language') && v.isEmpty) return '請填寫$localized';
          return v.length > limit ? '內容太長，請縮短至 $limit 字元以內' : null;
        },
      );
    }
    if (_body(key)) return SelectableText(text.isEmpty ? '尚未設定，點右上角編輯。' : text);
    return SelectableText.rich(
      TextSpan(
        children: [
          TextSpan(
            text: '•  $label：',
            style: const TextStyle(fontWeight: FontWeight.bold),
          ),
          TextSpan(
            text: text.isEmpty ? '未設定' : text,
            style: text.isEmpty ? TextStyle(color: Theme.of(context).hintColor) : null,
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final file = widget.file;
    return Scaffold(
      appBar: AppBar(
        title: Text(file.filename),
        actions: [
          IconButton(
            tooltip: '複製 Markdown',
            icon: const Icon(Icons.copy_rounded),
            onPressed: () async {
              await Clipboard.setData(ClipboardData(text: file.markdown(_values)));
              if (context.mounted) {
                ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('已複製 Markdown')));
              }
            },
          ),
          if (_editing)
            TextButton(onPressed: _saving ? null : _save, child: const Text('儲存'))
          else
            IconButton(
              tooltip: '編輯',
              onPressed: () => setState(() => _editing = true),
              icon: const Icon(Icons.edit_outlined),
            ),
        ],
      ),
      body: ContentFrame(
        child: Form(
          key: _form,
          child: ListView(
            padding: const EdgeInsets.fromLTRB(22, 18, 22, 64),
            children: [
              Container(
                decoration: BoxDecoration(
                  border: Border(left: BorderSide(color: theme.colorScheme.primary, width: 3)),
                ),
                padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
                child: Text('關於這份檔案\n${file.note}\n每次對話都會讀取，這段說明不屬於檔案。', style: theme.textTheme.bodyMedium),
              ),
              const SizedBox(height: 26),
              Text(file.filename, style: theme.textTheme.headlineMedium?.copyWith(fontWeight: FontWeight.bold)),
              const SizedBox(height: 20),
              for (final key in file.fields) Padding(padding: const EdgeInsets.only(bottom: 14), child: _field(key)),
            ],
          ),
        ),
      ),
    );
  }
}
