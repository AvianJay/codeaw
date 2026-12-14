import 'dart:async';

import 'package:flutter/material.dart';

import '../../data/companion.dart';
import '../../data/models.dart';
import '../chat/companion_model_picker.dart';
import '../common/error_text.dart';

/// Shared by first run and Settings. Management credentials never enter the
/// companion settings patch (or the ordinary model discovery request).
class CompanionProviderDraft {
  CompanionProviderDraft(this.saved, {this.firstRun = false}) {
    provider = saved.json['provider'] as String? ?? 'custom';
    protocol = saved.json['protocol'] as String?;
    if (saved.configured || saved.baseUrl != 'https://api.openai.com/v1') {
      url.text = saved.baseUrl;
    }
    model.text = saved.model;
    utility.text = saved.utilityModel ?? '';
    image.text = saved.imageModel ?? '';
    ready = saved.configured;
  }

  final CompanionInfo saved;
  final bool firstRun;
  final url = TextEditingController();
  final apiKey = TextEditingController();
  final model = TextEditingController();
  final utility = TextEditingController();
  final image = TextEditingController();
  late String provider;
  String? protocol;
  bool ready = false;
  bool provisioning = false;
  bool discovering = false;

  bool get supported => saved.json.containsKey('provider');
  bool get matchesSaved =>
      saved.configured &&
      provider == (saved.json['provider'] ?? 'custom') &&
      url.text.trim() == saved.baseUrl;

  Map<String, dynamic> get endpoint => {
    if (supported) 'provider': provider,
    if (url.text.trim().isNotEmpty) 'baseUrl': url.text.trim(),
    if (provider != 'cpa' && apiKey.text.trim().isNotEmpty)
      'apiKey': apiKey.text.trim(),
  };

  Map<String, dynamic> settings() {
    if (provisioning) throw '請等候 CPA 完成驗證';
    if (!firstRun &&
        !saved.configured &&
        provider == 'custom' &&
        url.text.trim().isEmpty &&
        apiKey.text.isEmpty) {
      return {}; // An offline avatar/persona edit needs no model provider.
    }
    if (supported && url.text.trim().isEmpty) throw '請先輸入 API 位址';
    if (firstRun &&
        provider != 'cpa' &&
        apiKey.text.trim().isEmpty &&
        !matchesSaved) {
      throw '請輸入 API key';
    }
    if (discovering && !matchesSaved) throw '正在辨識模型，請稍候';
    if (provider == 'cpa' && !ready) throw '請先建立並驗證 CPA 專用金鑰';
    if (model.text.trim().isEmpty) throw '請選擇或輸入模型 ID';
    return {
      ...endpoint,
      'protocol': ?protocol,
      'model': model.text.trim(),
      if (saved.supportsImageTool && !firstRun)
        'imageModel': provider == 'den' || image.text.trim().isEmpty
            ? null
            : image.text.trim(),
      if (!firstRun)
        'utilityModel': utility.text.trim().isEmpty
            ? null
            : utility.text.trim(),
    };
  }

  void dispose() {
    for (final controller in [url, apiKey, model, utility, image]) {
      controller.dispose();
    }
  }
}

class CompanionProviderFields extends StatefulWidget {
  const CompanionProviderFields({
    super.key,
    required this.api,
    required this.draft,
  });
  final CompanionApi api;
  final CompanionProviderDraft draft;

  @override
  State<CompanionProviderFields> createState() => _ProviderFieldsState();
}

class _ProviderFieldsState extends State<CompanionProviderFields>
    with AutomaticKeepAliveClientMixin {
  CompanionProviderDraft get d => widget.draft;
  final _admin = TextEditingController();
  final _keyFocus = FocusNode();
  final _modelFocus = FocusNode();
  final _utilityFocus = FocusNode();
  final _imageFocus = FocusNode();
  List<String> _imageModels = [];
  List<String> _models = [];
  int _revision = 0;
  bool _editedModel = false;
  String? _message;
  String? get _savedCpa => widget.api.info?.json['cpaEndpoint'] as String?;
  bool get _useSavedCpa => _savedCpa != null && d.url.text.trim() == _savedCpa;
  @override
  bool get wantKeepAlive => true;

  @override
  void initState() {
    super.initState();
    _keyFocus.addListener(_keyBlur);
    if (d.supported && d.matchesSaved) unawaited(_discover());
  }

  @override
  void dispose() {
    _keyFocus.dispose();
    _utilityFocus.dispose();
    _imageFocus.dispose();
    _modelFocus.dispose();
    _admin.dispose();
    super.dispose();
  }

  void _keyBlur() {
    if (!_keyFocus.hasFocus &&
        d.apiKey.text.trim().isNotEmpty &&
        !d.discovering &&
        _models.isEmpty) {
      unawaited(_discover());
    }
  }

  void _invalidate({bool address = false}) {
    _revision++;
    d.discovering = false;
    _models = [];
    _imageModels = [];
    d.image.text = d.matchesSaved && d.apiKey.text.isEmpty
        ? d.saved.imageModel ?? ''
        : '';
    _message = null;
    if (address) {
      // Never forward even an unsaved key to a different address.
      _admin.clear();
      d.apiKey.clear();
      d.ready = d.matchesSaved;
    }
  }

  void _changeProvider(String? provider) {
    if (provider == null || provider == d.provider) return;
    setState(() {
      d.provider = provider;
      final original = provider == d.saved.json['provider'];
      d.protocol = provider == 'den'
          ? 'chat'
          : original
          ? d.saved.json['protocol'] as String?
          : 'responses';
      d.url.text = original
          ? d.saved.baseUrl
          : provider == 'cpa'
          ? _savedCpa ?? ''
          : '';
      d.model.text = original ? d.saved.model : '';
      d.utility.text = original ? d.saved.utilityModel ?? '' : '';
      _editedModel = false;
      _invalidate(address: true);
    });
    if (d.matchesSaved) unawaited(_discover());
  }

  void _accept(Map<String, dynamic> result) {
    _models = (result['models'] as List).whereType<String>().toList();
    _imageModels = (result['imageModels'] as List? ?? const [])
        .whereType<String>()
        .toList();
    _message = result['offline'] == true
        ? '無法更新，暫時使用此端點上次取得的清單。'
        : _models.isEmpty
        ? '沒有列出聊天模型，可手動輸入模型 ID。'
        : null;
    if (_models.isNotEmpty &&
        !_editedModel &&
        (!d.matchesSaved || d.apiKey.text.trim().isNotEmpty) &&
        !_models.contains(d.model.text)) {
      d.model.text = _models.first;
    }
  }

  Future<void> _discover({bool refresh = false}) async {
    if (!d.supported ||
        d.discovering ||
        d.provisioning ||
        d.url.text.trim().isEmpty) {
      return;
    }
    if (!d.ready && d.apiKey.text.trim().isEmpty) return;
    final revision = ++_revision;
    setState(() {
      d.discovering = true;
      _message = null;
    });
    try {
      final result = await widget.api.discoverModels(
        d.endpoint,
        refresh: refresh,
      );
      if (!mounted || revision != _revision) return;
      setState(() => _accept(result));
    } catch (e) {
      if (mounted && revision == _revision) {
        setState(() => _message = errorText('$e'));
      }
    } finally {
      if (mounted && revision == _revision) {
        setState(() => d.discovering = false);
      }
    }
  }

  Future<void> _provision() async {
    final address = d.url.text.trim();
    final useSaved = _useSavedCpa;
    if (address.isEmpty || (!useSaved && _admin.text.trim().isEmpty)) {
      setState(() => _message = '請輸入 CPA 管理端點與 Management Key。');
      return;
    }
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('連接 CPA？'),
        content: SingleChildScrollView(
          child: Text(
            '$address\n\n${useSaved ? "使用電腦上已儲存的管理連線" : "僅這次使用 Management Key"}，為這台電腦建立或重用一把夥伴 API key，並讀取模型清單。'
            '不會取代其他金鑰。若這是第一把金鑰，其他用戶端可能也需要驗證。僅對你管理的伺服器操作。\n\n儲存後才會切換端點；若取消儲存，已建立的金鑰仍會保留供下次使用。',
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('確認連接'),
          ),
        ],
      ),
    );
    if (!mounted || confirmed != true) return;
    setState(() {
      d.provisioning = true;
      _message = null;
    });
    try {
      final response = widget.api.provisionCpa(
        address,
        managementKey: useSaved ? null : _admin.text.trim(),
      );
      _admin.clear();
      final result = await response;
      if (!mounted) return;
      setState(() {
        d.url.text = result['baseUrl'] as String;
        d.ready = true;
        _accept(result);
      });
    } catch (e) {
      if (mounted) setState(() => _message = errorText('$e'));
    } finally {
      if (mounted) setState(() => d.provisioning = false);
    }
  }

  Future<void> _choose(TextEditingController field, FocusNode focus) async {
    final revision = _revision;
    final id = await showModalBottomSheet<String>(
      context: context,
      isScrollControlled: true,
      builder: (ctx) => CompanionModelPicker(
        option: ConfigOption({
          'id': 'model',
          'currentValue': field.text.trim(),
          'options': [
            for (final id in field == d.image ? _imageModels : _models)
              {'value': id},
          ],
        }),
        custom: () => Navigator.pop(ctx, ''),
      ),
    );
    if (!mounted || id == null || revision != _revision) return;
    if (id.isEmpty) {
      focus.requestFocus();
      return;
    }
    if (field == d.model) _editedModel = true;
    field.text = id;
  }

  Widget _modelField({bool utility = false}) {
    final field = utility ? d.utility : d.model;
    final focus = utility ? _utilityFocus : _modelFocus;
    return TextField(
      controller: field,
      focusNode: focus,
      autocorrect: false,
      enableSuggestions: false,
      onChanged: (_) {
        if (!utility) _editedModel = true;
      },
      decoration: InputDecoration(
        labelText: utility
            ? '記憶整理模型（選填）'
            : d.firstRun
            ? '模型'
            : '預設模型（聊天中也能切換）',
        helperText: utility ? '填寫後會傳送對話片段與相關記憶索引，產生待審核建議，也用於對話摘要。' : null,
        helperMaxLines: 3,
        suffixIcon: _models.isEmpty
            ? null
            : IconButton(
                tooltip: utility ? '選擇記憶整理模型' : '選擇模型',
                onPressed: () => _choose(field, focus),
                icon: const Icon(Icons.manage_search_rounded),
              ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final cpa = d.provider == 'cpa';
    final den = d.provider == 'den';
    final scheme = Theme.of(context).colorScheme;
    final note = Theme.of(
      context,
    ).textTheme.bodySmall?.copyWith(color: scheme.onSurfaceVariant);
    return AbsorbPointer(
      absorbing: d.provisioning,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (d.supported) ...[
            DropdownButtonFormField<String>(
              initialValue: d.provider,
              isExpanded: true,
              decoration: const InputDecoration(labelText: '服務來源'),
              items: const [
                DropdownMenuItem(value: 'custom', child: Text('OpenAI 相容（自訂）')),
                DropdownMenuItem(value: 'den', child: Text('Den')),
                DropdownMenuItem(value: 'cpa', child: Text('CLIProxyAPI（CPA）')),
              ],
              onChanged: _changeProvider,
            ),
            if (den)
              Text(
                '推薦使用另行授權的模型閘道。唯讀配對不能呼叫模型。舊版 Den 網頁金鑰可能有較多帳號權限。',
                style: note,
              ),
            const SizedBox(height: 12),
          ],
          TextField(
            controller: d.url,
            keyboardType: TextInputType.url,
            autocorrect: false,
            enableSuggestions: false,
            onChanged: (_) => setState(() => _invalidate(address: true)),
            decoration: InputDecoration(
              labelText: cpa && !d.ready
                  ? 'CPA 管理端點'
                  : den
                  ? 'Den 伺服器位址'
                  : 'API 位址',
              hintText: cpa
                  ? 'http://127.0.0.1:8317'
                  : den
                  ? 'https://den.example.org'
                  : 'https://api.openai.com/v1',
            ),
          ),
          const SizedBox(height: 10),
          if (cpa && !d.ready) ...[
            if (_useSavedCpa)
              Text('將使用「用量與額度」已設定的 CPA 管理連線。', style: note)
            else
              TextField(
                controller: _admin,
                obscureText: true,
                enableSuggestions: false,
                autocorrect: false,
                decoration: const InputDecoration(
                  labelText: 'Management Key（僅使用一次）',
                ),
              ),
            OutlinedButton.icon(
              onPressed: d.provisioning ? null : _provision,
              icon: const Icon(Icons.key_rounded),
              label: Text(d.provisioning ? '正在驗證…' : '建立或重用專用金鑰'),
            ),
          ] else ...[
            if (cpa)
              Text('已驗證專用 API key，只儲存在電腦上。', style: note)
            else
              TextField(
                controller: d.apiKey,
                focusNode: _keyFocus,
                obscureText: true,
                autocorrect: false,
                enableSuggestions: false,
                onChanged: (_) => setState(() => _invalidate()),
                onTapOutside: (_) => _keyFocus.unfocus(),
                decoration: InputDecoration(
                  labelText: den ? 'Den API key' : 'API key',
                  hintText: d.ready
                      ? '已設定，留空就不變更'
                      : den
                      ? 'tako_…'
                      : '只儲存在電腦上',
                ),
              ),
            if (den && d.supported)
              TextButton.icon(
                icon: const Icon(Icons.link),
                label: const Text('使用已授權的 Connected 模型閘道'),
                onPressed: d.discovering || d.url.text.trim().isEmpty
                    ? null
                    : () {
                        setState(() {
                          d.apiKey.text = 'connected:gateway';
                          _invalidate();
                        });
                        unawaited(_discover());
                      },
              ),
            if (d.supported)
              Row(
                children: [
                  Expanded(
                    child: Text(
                      d.discovering
                          ? '正在辨識模型…'
                          : _models.isEmpty
                          ? '也可以手動輸入模型 ID'
                          : '找到 ${_models.length} 個聊天模型',
                      style: note,
                    ),
                  ),
                  IconButton(
                    tooltip: '重新辨識模型',
                    onPressed:
                        d.discovering ||
                            (!d.ready && d.apiKey.text.trim().isEmpty)
                        ? null
                        : () => _discover(refresh: true),
                    icon: const Icon(Icons.refresh_rounded),
                  ),
                ],
              ),
          ],
          if (_message != null)
            Text(_message!, style: note?.copyWith(color: scheme.error)),
          if (!den && d.protocol != null)
            DropdownButtonFormField<String>(
              key: ValueKey(d.provider),
              initialValue: d.protocol,
              decoration: const InputDecoration(labelText: 'API 格式'),
              items: const [
                DropdownMenuItem(value: 'responses', child: Text('Responses')),
                DropdownMenuItem(
                  value: 'chat',
                  child: Text('Chat Completions'),
                ),
              ],
              onChanged: (v) => setState(() => d.protocol = v),
            ),
          const SizedBox(height: 8),
          if (d.saved.configured && !d.matchesSaved)
            Text('切換後，既有對話的新回合也會傳給此端點；若舊模型不可用，請在聊天中改選。', style: note),
          _modelField(),
          if (!d.firstRun) ...[
            const SizedBox(height: 8),
            _modelField(utility: true),
            if (d.saved.supportsImageTool && !den) ...[
              const SizedBox(height: 8),
              TextField(
                controller: d.image,
                focusNode: _imageFocus,
                autocorrect: false,
                enableSuggestions: false,
                decoration: InputDecoration(
                  labelText: '生圖模型（留空自動選擇）',
                  hintText: '例如 gpt-image-2.6',
                  helperText:
                      '優先使用服務列出的 gpt-image-2.6。聊天輸入 /image 描述 即直接生圖 1 張，可能計費；附上的相片會送至此服務。',
                  helperMaxLines: 4,
                  suffixIcon: _imageModels.isEmpty
                      ? null
                      : IconButton(
                          tooltip: '選擇預設生圖模型',
                          onPressed: () => _choose(d.image, _imageFocus),
                          icon: const Icon(Icons.manage_search_rounded),
                        ),
                ),
              ),
            ],
          ],
        ],
      ),
    );
  }
}
