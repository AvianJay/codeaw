import 'package:flutter/material.dart';

import '../../data/memory_api.dart';
import '../../util/i18n.dart';
import '../common/adaptive.dart';
import 'memory_widgets.dart';

/// Creates a memory, or changes [entry]. Returns the saved memory.
Future<Json?> showMemoryEditor(BuildContext context, MemoryApi api, {Json? entry, String? body, String? title, String? project, String? projectName, List<String> sources = const []}) =>
    showAdaptiveSheet<Json>(
      context: context,
      builder: (_) => _MemoryEditor(api: api, entry: entry, body: body, title: title, project: project, projectName: projectName, sources: sources),
    );

class _MemoryEditor extends StatefulWidget {
  const _MemoryEditor({required this.api, this.entry, this.body, this.title, this.project, this.projectName, required this.sources});
  final MemoryApi api;
  final Json? entry;
  final String? body, title, project, projectName;
  final List<String> sources;

  @override
  State<_MemoryEditor> createState() => _MemoryEditorState();
}

class _MemoryEditorState extends State<_MemoryEditor> {
  late final _title = TextEditingController(text: widget.title ?? widget.entry?['title'] as String? ?? '');
  late final _body = TextEditingController(text: widget.body ?? widget.entry?['body'] as String? ?? widget.entry?['content'] as String? ?? '');
  late final _tags = TextEditingController(text: (widget.entry?['tags'] as List? ?? const []).join(', '));
  late String _type = widget.entry?['type'] as String? ?? 'fact';
  late String _scope = widget.entry?['scope'] as String? ?? (_project != null ? 'project' : 'shared');
  late String? _project = widget.entry?['projectKey'] as String? ?? widget.project;
  late bool _pinned = widget.entry?['pinned'] == true;
  late int? _expires = (widget.entry?['expires'] as num?)?.toInt();
  late int? _revision = (widget.entry?['revision'] as num?)?.toInt();
  bool _saving = false;
  String? _error;
  Json? _conflict, _duplicate;

  @override
  void dispose() {
    _title.dispose();
    _body.dispose();
    _tags.dispose();
    super.dispose();
  }

  Future<void> _save({bool allowSimilar = false}) async {
    if (_body.text.trim().isEmpty) {
      setState(() => _error = tr('請填寫內容', 'Write what should be remembered'));
      return;
    }
    setState(() {
      _saving = true;
      _error = null;
    });
    final id = widget.entry?['id'] ?? widget.entry?['ref'];
    final chosen = widget.api.projects.where((p) => p['key'] == _project).firstOrNull;
    try {
      final r = await widget.api.change('write', {
        'id': ?id,
        'expectedRevision': ?(id == null ? null : _revision),
        'title': _title.text.trim(), 'body': _body.text.trim(), 'type': _type, 'scope': _scope, 'pinned': _pinned,
        'tags': [for (final t in _tags.text.split(RegExp(r'[,，、]'))) if (t.trim().isNotEmpty) t.trim()],
        'expires': _expires,
        if (_scope == 'project' && _project != null) ...{'project': _project, 'projectName': chosen?['name'] ?? widget.projectName ?? widget.entry?['project'] ?? _project},
        if (id == null && widget.sources.isNotEmpty) 'sources': widget.sources,
        if (allowSimilar) 'allowSimilar': true,
      });
      if (mounted) Navigator.pop(context, (r['memory'] as Map?)?.cast<String, dynamic>() ?? {});
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _conflict = memoryConflict(e);
        _duplicate = memoryDuplicate(e);
        _error = _conflict == null && _duplicate == null ? memoryError(e) : null;
      });
    }
  }

  Future<void> _pickExpiry() async {
    final now = DateTime.now();
    final d = await showDatePicker(context: context, initialDate: memoryTime(_expires) ?? now.add(const Duration(days: 30)), firstDate: now, lastDate: now.add(const Duration(days: 3650)));
    if (d != null) setState(() => _expires = d.add(const Duration(hours: 23, minutes: 59)).millisecondsSinceEpoch);
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme, api = widget.api;
    final projects = {
      for (final p in api.projects.take(80)) '${p['key']}': '${p['name']}',
      ?_project: '${api.projects.where((p) => p['key'] == _project).firstOrNull?['name'] ?? widget.projectName ?? widget.entry?['project'] ?? _project}',
    };
    return Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.viewInsetsOf(context).bottom),
      child: SafeArea(
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 0, 20, 8),
            child: Text(widget.entry == null ? tr('新增共享記憶', 'New shared memory') : tr('編輯記憶', 'Edit memory'), style: Theme.of(context).textTheme.titleLarge),
          ),
          Flexible(
            child: SingleChildScrollView(
              padding: const EdgeInsets.fromLTRB(20, 8, 20, 12),
              child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                TextField(controller: _title, maxLength: 200, textInputAction: TextInputAction.next, decoration: InputDecoration(labelText: tr('標題', 'Title'), hintText: tr('一句話，方便之後找到', 'One line that makes it easy to find'), counterText: '')),
                const SizedBox(height: 12),
                TextField(controller: _body, minLines: 4, maxLines: 14, decoration: InputDecoration(labelText: tr('內容', 'Content'), alignLabelWithHint: true, hintText: tr('寫清楚前因後果，沒看過這個對話的 Agent 也要能懂', 'Explain it so that an agent without this chat understands'))),
                const SizedBox(height: 16),
                Text(tr('誰會用到', 'Where it applies'), style: Theme.of(context).textTheme.labelLarge),
                const SizedBox(height: 6),
                Wrap(spacing: 8, children: [
                  for (final s in {'project', 'shared', 'personal', if (_scope == 'agent' || _scope == 'session') _scope})
                    ChoiceChip(label: Text(scopeLabel(s)), selected: _scope == s, onSelected: (_) => setState(() => _scope = s)),
                ]),
                if (_scope == 'project')
                  Padding(
                    padding: const EdgeInsets.only(top: 10),
                    child: DropdownButtonFormField<String>(
                      initialValue: _project,
                      isExpanded: true,
                      decoration: InputDecoration(labelText: tr('專案', 'Project')),
                      items: [for (final e in projects.entries) DropdownMenuItem(value: e.key, child: Text(e.value, overflow: TextOverflow.ellipsis))],
                      onChanged: (v) => setState(() => _project = v),
                    ),
                  ),
                const SizedBox(height: 16),
                DropdownButtonFormField<String>(
                  initialValue: memoryTypes.contains(_type) ? _type : 'fact',
                  decoration: InputDecoration(labelText: tr('類型', 'Type')),
                  items: [for (final t in memoryTypes) DropdownMenuItem(value: t, child: Text(typeLabel(t)))],
                  onChanged: (v) => setState(() => _type = v!),
                ),
                const SizedBox(height: 12),
                TextField(controller: _tags, decoration: InputDecoration(labelText: tr('標籤（用逗號分開）', 'Tags, separated by commas'))),
                SwitchListTile(contentPadding: EdgeInsets.zero, value: _pinned, onChanged: (v) => setState(() => _pinned = v), title: Text(tr('釘選', 'Pin')), subtitle: Text(tr('新對話開始時優先提供給 Agent', 'Offered first when a chat starts'))),
                ListTile(
                  contentPadding: EdgeInsets.zero,
                  title: Text(tr('到期日', 'Expires')),
                  subtitle: Text(_expires == null ? tr('不會過期', 'Never') : memoryTime(_expires)!.toString().substring(0, 10)),
                  onTap: _pickExpiry,
                  trailing: _expires == null ? const Icon(Icons.event_rounded) : IconButton(tooltip: tr('移除到期日', 'Remove'), icon: const Icon(Icons.close_rounded), onPressed: () => setState(() => _expires = null)),
                ),
                if (_conflict != null)
                  _Notice(
                    title: tr('${api.agentName('${(_conflict!['author'] as Map?)?['agent'] ?? ''}')} 剛改過這則記憶', '${api.agentName('${(_conflict!['author'] as Map?)?['agent'] ?? ''}')} changed this memory meanwhile'),
                    text: '${_conflict!['body']}',
                    actions: [
                      TextButton(onPressed: () => setState(() { _body.text = '${_conflict!['body']}'; _title.text = '${_conflict!['title']}'; _revision = (_conflict!['revision'] as num).toInt(); _conflict = null; }), child: Text(tr('改用新版', 'Use theirs'))),
                      TextButton(onPressed: () { _revision = (_conflict!['revision'] as num).toInt(); setState(() => _conflict = null); _save(); }, child: Text(tr('以我的為準', 'Keep mine'))),
                    ],
                  ),
                if (_duplicate != null)
                  _Notice(
                    title: tr('已經有很像的記憶', 'A similar memory exists'),
                    text: '${_duplicate!['title']}\n${_duplicate!['body']}',
                    actions: [TextButton(onPressed: () => _save(allowSimilar: true), child: Text(tr('仍要新增', 'Save anyway')))],
                  ),
                if (_error != null) Padding(padding: const EdgeInsets.only(top: 8), child: Text(_error!, style: TextStyle(color: scheme.error))),
              ]),
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 4, 20, 12),
            child: FilledButton(
              onPressed: _saving || _conflict != null || (_scope == 'project' && _project == null) ? null : _save,
              child: _saving ? const SizedBox.square(dimension: 18, child: CircularProgressIndicator(strokeWidth: 2)) : Text(tr('儲存', 'Save')),
            ),
          ),
        ]),
      ),
    );
  }
}

class _Notice extends StatelessWidget {
  const _Notice({required this.title, required this.text, required this.actions});
  final String title, text;
  final List<Widget> actions;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Card(
      margin: const EdgeInsets.only(top: 10),
      color: scheme.secondaryContainer,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 4),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(title, style: TextStyle(fontWeight: FontWeight.w600, color: scheme.onSecondaryContainer)),
          const SizedBox(height: 4),
          Text(text, maxLines: 8, overflow: TextOverflow.ellipsis, style: TextStyle(color: scheme.onSecondaryContainer)),
          Align(alignment: Alignment.centerRight, child: Wrap(children: actions)),
        ]),
      ),
    );
  }
}
