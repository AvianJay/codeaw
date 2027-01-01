import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;

import 'package:file_selector/file_selector.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:go_router/go_router.dart';
import 'package:image_picker/image_picker.dart';

import '../../app_state.dart';
import '../../data/mentions.dart';
import '../../data/models.dart';
import '../../data/session_controller.dart';
import '../../data/timeline.dart';
import '../../data/upload_progress.dart';
import '../../main.dart';
import '../../util/image_clipboard.dart';
import '../../util/recent_photos.dart';
import '../common/adaptive.dart';
import '../common/app_theme.dart';
import '../common/auto_accept_sheet.dart';
import '../common/widgets.dart';
import '../memory/memory_sheets.dart';
import '../../util/i18n.dart';
import '../../data/memory_api.dart';
import 'codex_permissions.dart';
import 'companion_model_picker.dart';
import 'items.dart';

class _FileUpload {
  _FileUpload(this.name, this.index, this.count);
  final String name;
  final int index;
  final int count;
  int? total;
  int sent = 0;
  bool transferring = false;
  double? get fraction => !transferring || total == null
      ? null
      : total == 0
      ? 1
      : (sent / total!).clamp(0, 1);
}

String _uploadSize(int bytes) => bytes >= 1024 * 1024
    ? '${(bytes / (1024 * 1024)).toStringAsFixed(2)} MiB'
    : bytes >= 1024
    ? '${(bytes / 1024).toStringAsFixed(1)} KiB'
    : '$bytes B';

class _UploadProgress extends StatelessWidget {
  const _UploadProgress({required this.upload});
  final _FileUpload upload;

  @override
  Widget build(BuildContext context) {
    final fraction = upload.fraction;
    final status = !upload.transferring
        ? '讀取檔案…'
        : fraction == 1
        ? '等待電腦確認…'
        : '上傳中';
    final sizes = upload.total == null
        ? status
        : '${_uploadSize(upload.sent)} / ${_uploadSize(upload.total!)} · $status';
    final scheme = Theme.of(context).colorScheme;
    return Padding(
      key: const ValueKey('file-upload-progress'),
      padding: const EdgeInsets.fromLTRB(12, 5, 12, 5),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            children: [
              Icon(
                Icons.cloud_upload_outlined,
                size: 16,
                color: scheme.primary,
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  upload.name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 12),
                ),
              ),
              const SizedBox(width: 8),
              if (upload.count > 1) ...[
                Text(
                  '${upload.index}/${upload.count}',
                  style: TextStyle(
                    fontSize: 11,
                    color: scheme.onSurfaceVariant,
                  ),
                ),
                const SizedBox(width: 8),
              ],
              Text(
                fraction == null ? '準備中' : '${(fraction * 100).floor()}%',
                key: const ValueKey('file-upload-percent'),
                style: TextStyle(fontSize: 12, color: scheme.primary),
              ),
            ],
          ),
          const SizedBox(height: 3),
          LinearProgressIndicator(
            key: const ValueKey('file-upload-bar'),
            value: fraction,
            minHeight: 3,
            borderRadius: BorderRadius.circular(3),
          ),
          const SizedBox(height: 3),
          Text(
            sizes,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(fontSize: 11, color: scheme.onSurfaceVariant),
          ),
        ],
      ),
    );
  }
}

class Composer extends StatefulWidget {
  const Composer({
    super.key,
    required this.controller,
    this.imageClipboard,
    this.pickFiles,
  });
  final SessionController controller;
  final ImageClipboard? imageClipboard;

  /// Chooses files to send; defaults to the platform file picker.
  final Future<List<XFile>> Function()? pickFiles;

  @override
  State<Composer> createState() => _ComposerState();
}

class _ComposerState extends State<Composer> with WidgetsBindingObserver {
  late final _text = _ComposerTextController(() => c.draftMentions.keys);
  final _focus = FocusNode();
  final _images = <ClipboardImage>[];

  /// The recent-photos strip (long-press "+") and the photos picked from it, by gallery id.
  bool _showRecentPhotos = false;
  final _recentPicked = <String, ClipboardImage>{};
  final _uploads = <_Upload>[];
  final _attachMenu = MenuController();
  final _highlightKey = GlobalKey();
  late final ImageClipboard _clipboard;
  late final VoidCallback _stopPasteListener;
  int _readingImages = 0;
  int _attachGeneration = 0;
  MessageItem? _editing;
  bool _pickingFiles = false;
  _FileUpload? _fileUpload;

  // `@` completion: the word before the cursor and the bridge's matches for it.
  ({int start, String query})? _mention;
  List<FileSuggestion> _files = const [];
  bool _searchingFiles = false;
  Timer? _fileSearch;
  int _fileSearchGeneration = 0;
  int _highlight = 0;

  /// Escape hides suggestions until the text changes.
  String? _dismissed;

  SessionController get c => widget.controller;
  bool get _supportsImages => c.desktopSync || (c.agent?.image ?? true);

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _focus.addListener(_focusChanged);
    _clipboard = widget.imageClipboard ?? ImageClipboard();
    _stopPasteListener = _clipboard.listen(
      canPaste: () => mounted && _focus.hasFocus && _supportsImages,
      onPaste: (paste) => unawaited(_consumePaste(paste)),
    );
    _text.text = c.draft;
    _text.addListener(_onTextChanged);
  }

  void _focusChanged() {
    if (mounted) setState(() {});
  }

  /// The keyboard height is read from the view, which nothing above rebuilds us for:
  /// without this the layout chosen while the keyboard was moving would stay.
  @override
  void didChangeMetrics() {
    if (mounted) setState(() {});
  }

  void _dismissKeyboard() {
    _focus.unfocus();
    SystemChannels.textInput.invokeMethod<void>('TextInput.hide');
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _stopPasteListener();
    _fileSearch?.cancel();
    _text.dispose();
    _focus.dispose();
    super.dispose();
  }

  @override
  void didUpdateWidget(Composer oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!identical(oldWidget.controller, c)) {
      _dismissKeyboard();
      _attachGeneration++;
      _readingImages = 0;
      _pickingFiles = false;
      _fileUpload = null;
      _images.clear();
      _uploads.clear();
      _showRecentPhotos = false;
      _recentPicked.clear();
      _closeMention();
      if (_attachMenu.isOpen) _attachMenu.close();
      _text.text = c.draft;
    } else if (_text.text != c.draft) {
      _text.value = TextEditingValue(
        text: c.draft,
        selection: TextSelection.collapsed(offset: c.draft.length),
      );
    }
    if (c.editing != null && !identical(c.editing, _editing)) _focus.requestFocus();
    _editing = c.editing;
  }

  void _onTextChanged() {
    c.draft = _text.text;
    _highlight = 0;
    _updateMention();
    setState(() {});
  }

  /// Long-press on "+": a strip of the newest gallery photos, or the gallery picker where
  /// the photos cannot be listed (web, desktop).
  void _toggleRecentPhotos() {
    if (!_supportsImages) return;
    if (_attachMenu.isOpen) _attachMenu.close();
    HapticFeedback.selectionClick();
    if (!recentPhotosSupported) {
      unawaited(_pickImages(ImageSource.gallery));
      return;
    }
    _dismissKeyboard();
    setState(() => _showRecentPhotos = !_showRecentPhotos);
  }

  Future<void> _toggleRecentPhoto(RecentPhoto photo) async {
    final existing = _recentPicked[photo.id];
    if (existing != null && _images.contains(existing)) {
      setState(() {
        _images.remove(existing);
        _recentPicked.remove(photo.id);
      });
      return;
    }
    final target = c;
    setState(() => _readingImages++);
    try {
      final bytes = await photo.forSending();
      if (!mounted || !identical(c, target)) return;
      if (bytes == null) {
        _message('無法讀取這張照片');
        return;
      }
      final image = ClipboardImage.fromBytes(bytes);
      setState(() {
        _images.add(image);
        _recentPicked[photo.id] = image;
      });
    } catch (_) {
      if (mounted) _message('無法讀取這張照片');
    } finally {
      if (mounted && identical(c, target)) setState(() => _readingImages--);
    }
  }

  Future<void> _pickImages(ImageSource source) async {
    final target = c;
    final generation = _attachGeneration;
    _dismissKeyboard();
    setState(() => _readingImages++);
    bool current() =>
        mounted && identical(c, target) && generation == _attachGeneration;
    try {
      final picker = ImagePicker();
      final files = source == ImageSource.camera
          ? [
              ?await picker.pickImage(
                source: source,
                maxWidth: 1600,
                maxHeight: 1600,
                imageQuality: 85,
              ),
            ]
          : await picker.pickMultiImage(
              maxWidth: 1600,
              maxHeight: 1600,
              imageQuality: 85,
            );
      for (final file in files) {
        if (!current()) return;
        // The Android picker can resize/transcode a photo without changing
        // its file name. Prefer the actual bytes over the original extension.
        final bytes = await file.readAsBytes();
        ClipboardImage image;
        try {
          image = ClipboardImage.fromBytes(bytes);
        } on FormatException {
          // Keep other formats available to chat providers that support them.
          image = ClipboardImage(bytes, _mimeType(file));
        }
        if (current()) setState(() => _images.add(image));
      }
    } catch (_) {
      if (current()) _message('無法讀取圖片，請檢查相簿／相機權限後重試');
    } finally {
      if (current()) setState(() => _readingImages--);
    }
  }

  // Larger images go up as files, so the prompt stays within model limits.
  static const _maxInlineImage = 4 * 1024 * 1024;

  Future<void> _transcribeAudio() async {
    final api = AppScope.read(context).companion;
    if (api == null || !identical(api.client, c.client)) return;
    _dismissKeyboard();
    try {
      const group = XTypeGroup(
        label: 'Audio',
        extensions: ['m4a', 'mp3', 'wav', 'ogg', 'webm', 'flac', 'aac'],
      );
      final file = await openFile(acceptedTypeGroups: [group]);
      if (file == null || !mounted) return;
      final bytes = await file.readAsBytes();
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('正在轉錄語音…'), duration: Duration(seconds: 2)),
      );
      final result = await api.transcribeAudio(bytes, file.name, mimeType: file.mimeType);
      if (!mounted) return;
      if (result.text.isEmpty) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('未辨識到語音文字')),
        );
        return;
      }
      final prefix = _text.text.isEmpty || _text.text.endsWith(' ') || _text.text.endsWith('\n') ? '' : ' ';
      _replace(_text.text.length, _text.text.length, '$prefix${result.text}');
      _focus.requestFocus();
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('語音轉文字失敗：$e')),
        );
      }
    }
  }

  Future<void> _pickMemories() async {
    final target = c;
    final picked = await showMemoryPicker(context, selected: target.memories);
    if (picked == null || !mounted) return;
    setState(() => target.memories
      ..clear()
      ..addAll(picked));
  }

  Future<void> _pickFiles() async {
    if (_pickingFiles) return;
    final target = c;
    final generation = _attachGeneration;
    _dismissKeyboard();
    setState(() {
      _pickingFiles = true;
      _readingImages++;
    });
    bool current() =>
        mounted && identical(c, target) && generation == _attachGeneration;
    try {
      final selected = await (widget.pickFiles ?? openFiles)();
      for (var index = 0; index < selected.length; index++) {
        final file = selected[index];
        if (!current()) return;
        final progress = _FileUpload(file.name, index + 1, selected.length);
        setState(() => _fileUpload = progress);
        final size = await file.length();
        if (!current()) return;
        if (size > maxUploadBytes) {
          throw const FormatException('檔案上限為 $uploadLimitLabel');
        }
        if (_supportsImages &&
            size <= _maxInlineImage &&
            RegExp(
              r'\.(png|jpe?g|webp|gif)$',
              caseSensitive: false,
            ).hasMatch(file.name)) {
          try {
            final image = ClipboardImage.fromBytes(await file.readAsBytes());
            if (!current()) return;
            setState(() => _images.add(image));
            continue;
          } on FormatException {
            // Not an image: stream the source as an ordinary file.
          }
        }
        setState(() => progress.total = size);
        final block = await target.client.uploadPickedFile(
          target.sessionId,
          file,
          onProgress: (sent, total) {
            if (!current()) return;
            setState(() {
              progress.sent = sent.clamp(0, total);
              progress.total = total;
              progress.transferring = true;
            });
          },
        );
        if (current()) {
          setState(() => _uploads.add(_Upload(file.name, size)..file = block));
        }
      }
    } catch (error) {
      if (current()) {
        _message('檔案上傳失敗：${error is UploadException ? error.message : error}');
      }
    } finally {
      if (current()) {
        setState(() {
          _readingImages--;
          _pickingFiles = false;
          _fileUpload = null;
        });
      }
    }
  }

  String _mimeType(XFile file) {
    final lower = file.name.toLowerCase();
    return file.mimeType ??
        (lower.endsWith('.png')
            ? 'image/png'
            : lower.endsWith('.webp')
            ? 'image/webp'
            : lower.endsWith('.gif')
            ? 'image/gif'
            : 'image/jpeg');
  }

  Future<bool> _consumePaste(
    Future<ImagePaste> future, {
    bool notifyEmpty = false,
  }) async {
    final target = c;
    final generation = _attachGeneration;
    setState(() => _readingImages++);
    bool current() =>
        mounted && identical(c, target) && generation == _attachGeneration;
    try {
      final paste = await future;
      if (!current() || !_supportsImages) return true;
      if (paste.images.isEmpty) {
        if (notifyEmpty) _message('剪貼簿中沒有圖片');
        return false;
      }
      setState(() => _images.addAll(paste.images));
      if (paste.text.isNotEmpty) {
        final value = _text.value;
        _text.value = value.replaced(
          value.selection.isValid
              ? value.selection
              : TextRange.collapsed(value.text.length),
          paste.text,
        );
      }
      return true;
    } catch (_) {
      if (current()) {
        _message(
          _clipboard.usesPasteEvents
              ? '無法讀取剪貼簿圖片，請在輸入框使用 Ctrl／⌘＋V 貼上'
              : '無法貼上剪貼簿圖片，請重新複製圖片後再貼上',
        );
      }
      return !current();
    } finally {
      if (current()) setState(() => _readingImages--);
    }
  }

  void _message(String message) => ScaffoldMessenger.of(
    context,
  ).showSnackBar(SnackBar(content: Text(message)));

  Future<bool> _pasteImage({bool notifyEmpty = false}) {
    if (!_supportsImages) return Future.value(false);
    return _consumePaste(_clipboard.read(), notifyEmpty: notifyEmpty);
  }

  void _insertKeyboardImage(KeyboardInsertedContent content) {
    if (!_supportsImages ||
        !ClipboardImage.mimeTypes.contains(content.mimeType)) {
      return;
    }
    try {
      final bytes = content.data;
      if (bytes == null || bytes.isEmpty) {
        throw const FormatException('Missing image bytes');
      }
      setState(() => _images.add(ClipboardImage.fromBytes(bytes)));
    } catch (_) {
      _message('無法貼上圖片，請使用「貼上剪貼簿圖片」或從相簿選擇');
    }
  }

  void _send({bool queue = false}) {
    if (_readingImages > 0 || _uploads.any((u) => u.file == null)) return;
    if (c.editing != null) {
      unawaited(_sendEdit());
      return;
    }
    final text = _text.text.trim();
    if (text.isEmpty && _images.isEmpty && _uploads.isEmpty) return;
    final blocks = <Map<String, dynamic>>[
      if (text.isNotEmpty) ...promptBlocks(text, c.draftMentions),
      for (final upload in _uploads) upload.file!,
      for (final img in _images)
        {
          'type': 'image',
          'mimeType': img.mimeType,
          'data': base64Encode(img.bytes),
        },
    ];
    final target = c;
    final images = List<ClipboardImage>.of(_images);
    final uploads = List<_Upload>.of(_uploads);
    final mentions = Map<String, String>.of(c.draftMentions);
    final memories = List<MemoryEntry>.of(c.memories);
    c.memories.clear();
    unawaited(
      target.send(blocks, queue: queue, memoryRefs: [for (final m in memories) m.baseRef]).then((sent) {
        if (!sent && target.memories.isEmpty) target.memories.addAll(memories);
        if (!sent &&
            mounted &&
            identical(c, target) &&
            _text.text.isEmpty &&
            _images.isEmpty &&
            _uploads.isEmpty) {
          c.draftMentions.addAll(mentions);
          _text.text = text;
          setState(() {
            _images.addAll(images);
            _uploads.addAll(uploads);
          });
        }
      }),
    );
    c.draftMentions.clear();
    _text.clear();
    setState(() {
      _images.clear();
      _uploads.clear();
      _showRecentPhotos = false;
      _recentPicked.clear();
    });
  }

  /// Sends the edited message as the start of a new branch and opens that chat.
  Future<void> _sendEdit() async {
    final text = _text.text.trim();
    final blocks = <Map<String, dynamic>>[
      if (text.isNotEmpty) ...promptBlocks(text, c.draftMentions),
      for (final upload in _uploads) upload.file!,
      for (final img in _images)
        {
          'type': 'image',
          'mimeType': img.mimeType,
          'data': base64Encode(img.bytes),
        },
      ...c.editKeep,
    ];
    if (blocks.isEmpty) return;
    final state = AppScope.read(context);
    final router = GoRouter.of(context);
    final messenger = ScaffoldMessenger.of(context);
    final wide = MediaQuery.sizeOf(context).width >= tabletBreakpoint;
    final target = c;
    final hub = state.hub;
    final replace = state.editReplace;
    // The original chat's page must outlive its deletion until we navigate away.
    if (replace) hub?.hold(target.sessionId);
    final branch = await target.submitEdit(blocks, replace: replace);
    if (branch == null || !branch.replaced) hub?.release(target.sessionId);
    if (branch == null) return;
    if (mounted && identical(c, target)) {
      setState(() {
        _images.clear();
        _uploads.clear();
      });
    }
    await state.sessions?.refresh();
    final route = '${sessionRoute(branch.sessionId)}&cwd=${Uri.encodeQueryComponent(branch.cwd)}';
    if (wide) {
      router.go(route);
    } else {
      router.pushReplacement(route);
    }
    messenger.showSnackBar(
      SnackBar(
        content: Text(
          branch.replaced
              ? '已從編輯的訊息重新開始，原對話已移除'
              : replace
              ? '已建立新分支；原對話仍有工作進行，因此保留'
              : '已建立新分支，原對話保留',
        ),
      ),
    );
  }

  /// Replaces `start..end` and puts the cursor after the inserted text.
  void _replace(int start, int end, String insert) {
    final text = _text.text.replaceRange(start, end, insert);
    _text.value = TextEditingValue(
      text: text,
      selection: TextSelection.collapsed(offset: start + insert.length),
    );
  }

  List<Map<String, dynamic>> get _commands {
    final t = _text.text;
    if (_dismissed == t ||
        !t.startsWith('/') ||
        t.contains(' ') ||
        t.contains('\n')) {
      return const [];
    }
    final q = t.substring(1).toLowerCase();
    return c.timeline.commands
        .where((cmd) => '${cmd['name']}'.toLowerCase().contains(q))
        .take(30)
        .toList();
  }

  void _pickCommand(Map<String, dynamic> cmd) {
    final hint = (cmd['input'] as Map?)?['hint'];
    _replace(0, _text.text.length, '/${cmd['name']}${hint != null ? ' ' : ''}');
    _focus.requestFocus();
  }

  void _startCommand() {
    _replace(0, _text.text.length, '/');
    _focus.requestFocus();
  }

  /// The `@word` being typed at the cursor, unless it is a mention already picked.
  ({int start, String query})? _mentionAt(TextEditingValue value) {
    final cursor = value.selection;
    if (c.cwd.isEmpty ||
        !cursor.isValid ||
        !cursor.isCollapsed ||
        cursor.baseOffset > value.text.length) {
      return null;
    }
    final before = value.text.substring(0, cursor.baseOffset);
    final start = before.lastIndexOf('@');
    if (start < 0 || !mentionCanStartAt(before, start)) return null;
    final query = before.substring(start + 1);
    if (query.contains(RegExp(r'\s')) || c.draftMentions.containsKey(query)) {
      return null;
    }
    return (start: start, query: query);
  }

  void _updateMention() {
    final next = _mentionAt(_text.value);
    if (next == _mention) return;
    _mention = next;
    _fileSearch?.cancel();
    final generation = ++_fileSearchGeneration;
    if (next == null) {
      _files = const [];
      _searchingFiles = false;
      return;
    }
    // Earlier matches stay listed until the bridge answers for this query.
    _searchingFiles = true;
    final target = c;
    _fileSearch = Timer(const Duration(milliseconds: 120), () async {
      var files = const <FileSuggestion>[];
      try {
        files = await target.searchFiles(next.query);
      } catch (_) {
        // Offline or not allowed: show no matches rather than an error.
      }
      if (!mounted ||
          generation != _fileSearchGeneration ||
          !identical(target, c)) {
        return;
      }
      setState(() {
        _files = files;
        _searchingFiles = false;
        _highlight = 0;
      });
    });
  }

  void _closeMention() {
    _fileSearch?.cancel();
    _fileSearchGeneration++;
    _mention = null;
    _files = const [];
    _searchingFiles = false;
    _highlight = 0;
  }

  /// Folders open for further completion unless [folder] mentions the folder itself.
  void _pickFile(FileSuggestion file, {bool folder = false}) {
    final mention = _mention;
    final cursor = _text.selection;
    if (mention == null || !cursor.isValid) return;
    final complete = !file.directory || folder;
    if (complete) c.draftMentions[file.token] = fileUriOf(file.path);
    _replace(
      mention.start,
      cursor.baseOffset,
      '@${file.token}${complete ? ' ' : ''}',
    );
    _focus.requestFocus();
  }

  void _startMention() {
    final value = _text.value;
    final selection = value.selection.isValid
        ? value.selection
        : TextSelection.collapsed(offset: value.text.length);
    final space = mentionCanStartAt(value.text, selection.start) ? '' : ' ';
    _replace(selection.start, selection.end, '$space@');
    _focus.requestFocus();
  }

  bool get _mentioning => _mention != null && _dismissed != _text.text;

  int get _suggestionCount {
    final commands = _commands.length;
    return commands > 0 ? commands : (_mentioning ? _files.length : 0);
  }

  void _acceptSuggestion(int index) {
    final commands = _commands;
    if (commands.isNotEmpty) {
      _pickCommand(commands[index]);
    } else if (_mentioning && index < _files.length) {
      _pickFile(_files[index]);
    }
  }

  void _moveHighlight(int delta, int count) {
    setState(() => _highlight = (_highlight + delta) % count);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final target = _highlightKey.currentContext;
      if (target == null) return;
      Scrollable.ensureVisible(
        target,
        alignmentPolicy: delta > 0
            ? ScrollPositionAlignmentPolicy.keepVisibleAtEnd
            : ScrollPositionAlignmentPolicy.keepVisibleAtStart,
      );
    });
  }

  /// Arrow keys, Tab/Enter and Escape drive the suggestion list on hardware keyboards.
  KeyEventResult _onKey(FocusNode node, KeyEvent event) {
    if (event is KeyUpEvent) return KeyEventResult.ignored;
    final keyboard = HardwareKeyboard.instance;
    if (keyboard.isControlPressed ||
        keyboard.isMetaPressed ||
        keyboard.isAltPressed ||
        keyboard.isShiftPressed) {
      return KeyEventResult.ignored;
    }
    if (event.logicalKey == LogicalKeyboardKey.escape && _attachMenu.isOpen) {
      _attachMenu.close();
      return KeyEventResult.handled;
    }
    final count = _suggestionCount;
    if (count == 0 && !_mentioning) return KeyEventResult.ignored;
    switch (event.logicalKey) {
      case LogicalKeyboardKey.escape:
        setState(() => _dismissed = _text.text);
        return KeyEventResult.handled;
      case LogicalKeyboardKey.arrowDown when count > 0:
        _moveHighlight(1, count);
        return KeyEventResult.handled;
      case LogicalKeyboardKey.arrowUp when count > 0:
        _moveHighlight(-1, count);
        return KeyEventResult.handled;
      case LogicalKeyboardKey.tab ||
              LogicalKeyboardKey.enter ||
              LogicalKeyboardKey.numpadEnter
          when count > 0:
        _acceptSuggestion(_highlight.clamp(0, count - 1));
        return KeyEventResult.handled;
    }
    return KeyEventResult.ignored;
  }

  bool get _hasImageCommand =>
      c.agentId == 'companion' &&
      c.timeline.commands.any((cmd) => cmd['name'] == 'image');

  List<_AttachAction?> _attachActions() {
    final images = _supportsImages;
    final mobile =
        defaultTargetPlatform == TargetPlatform.android ||
        defaultTargetPlatform == TargetPlatform.iOS;
    final camera =
        images &&
        mobile &&
        ImagePicker().supportsImageSource(ImageSource.camera);
    final mention = c.cwd.isNotEmpty;
    // Commands only work at the start of an otherwise empty message.
    final command = c.timeline.commands.isNotEmpty && _text.text.isEmpty;
    return [
      if (images)
        _AttachAction(
          Icons.photo_library_outlined,
          '從相簿選擇',
          () => _pickImages(ImageSource.gallery),
        ),
      if (camera)
        _AttachAction(
          Icons.photo_camera_outlined,
          '拍照',
          () => _pickImages(ImageSource.camera),
        ),
      if (images)
        _AttachAction(
          Icons.content_paste_rounded,
          '貼上剪貼簿圖片',
          () => _pasteImage(notifyEmpty: true),
        ),
      if (command && _hasImageCommand && !c.running && c.editing == null)
        _AttachAction(
          Icons.auto_fix_high_rounded,
          '直接生圖',
          () {
            _replace(0, 0, '/image ');
            _focus.requestFocus();
          },
          shortcut: '/image',
        ),
      if (c.agentId == 'companion')
        _AttachAction(Icons.mic_none_rounded, '語音轉文字', _transcribeAudio),
      if (images) null,
      _AttachAction(Icons.attach_file_rounded, '上傳檔案', _pickFiles),
      if (mention)
        _AttachAction(
          Icons.alternate_email_rounded,
          '提及檔案',
          _startMention,
          shortcut: '@',
        ),
      if (c.client.supportsMemory && c.editing == null && AppScope.read(context).memory?.enabled == true)
        _AttachAction(Icons.lightbulb_outline_rounded, tr('附加記憶', 'Attach memories'), _pickMemories),
      if (command)
        _AttachAction(Icons.bolt_rounded, '斜線指令', _startCommand, shortcut: '/'),
    ];
  }

  List<Widget> _fileTiles(ColorScheme scheme) {
    if (_files.isEmpty) {
      return [
        ListTile(
          dense: true,
          leading: _searchingFiles
              ? const SizedBox.square(
                  dimension: 20,
                  child: Padding(
                    padding: EdgeInsets.all(2),
                    child: CircularProgressIndicator(strokeWidth: 2),
                  ),
                )
              : Icon(Icons.search_off_rounded, size: 20, color: scheme.outline),
          title: Text(
            _searchingFiles ? '搜尋檔案中…' : '找不到符合的檔案',
            style: TextStyle(color: scheme.outline),
          ),
        ),
      ];
    }
    return [
      for (final (i, file) in _files.indexed)
        ListTile(
          key: i == _highlight
              ? _highlightKey
              : ValueKey('mention:${file.token}'),
          dense: true,
          selected: i == _highlight,
          leading: Icon(
            file.directory ? Icons.folder_rounded : fileIcon(file.name),
            size: 20,
            color: file.directory ? scheme.primary : scheme.outline,
          ),
          title: Text(
            file.directory ? '${file.name}/' : file.name,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
          subtitle: file.relative.contains('/')
              ? Text(
                  file.relative.substring(0, file.relative.lastIndexOf('/')),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                )
              : null,
          trailing: file.directory
              ? IconButton(
                  tooltip: '提及這個資料夾',
                  icon: const Icon(Icons.alternate_email_rounded, size: 18),
                  onPressed: () => _pickFile(file, folder: true),
                )
              : null,
          onTap: () => _pickFile(file),
        ),
    ];
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final running = c.running;
    final agent = c.agent;
    final commands = _commands;
    final attachments = _attachActions();
    final editing = c.editing != null;
    final canSend =
        c.client.isOnline &&
        !c.waitingForDesktop &&
        _readingImages == 0 &&
        !_uploads.any((u) => u.file == null) &&
        !(editing && (running || c.submittingEdit)) &&
        (_text.text.trim().isNotEmpty ||
            _images.isNotEmpty ||
            _uploads.isNotEmpty ||
            (editing && c.editKeep.isNotEmpty));
    final wide = useWideLayout(context);
    // Scaffold removes body viewInsets after resizing; read the actual view
    // so the Done control and compact composer still see the keyboard.
    final view = View.of(context);
    final keyboardInset = view.viewInsets.bottom / view.devicePixelRatio;
    final keyboard = keyboardInset > 0;
    final screen = MediaQuery.sizeOf(context);
    // Only a phone on its side is short of room; a tablet keeps its selectors above the keyboard.
    final compact = screen.shortestSide < 600 && screen.height - keyboardInset < 430;
    return Padding(
      padding: wide
          ? const EdgeInsets.fromLTRB(16, 8, 16, 16)
          : EdgeInsets.zero,
      child: CallbackShortcuts(
        bindings: {
          const SingleActivator(LogicalKeyboardKey.enter, control: true): () {
            if (canSend) _send();
          },
          const SingleActivator(LogicalKeyboardKey.enter, meta: true): () {
            if (canSend) _send();
          },
        },
        child: Actions(
          actions: {
            PasteTextIntent: _ImagePasteAction(
              canPasteImage: () =>
                  _supportsImages && !_clipboard.usesPasteEvents,
              pasteImage: _pasteImage,
            ),
          },
          child: Material(
            color: scheme.surfaceContainerLow,
            shape: wide
                ? RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(CodeawRadii.xl - 4),
                    side: BorderSide(
                      color: scheme.outlineVariant.withValues(alpha: .7),
                    ),
                  )
                : Border(
                    top: BorderSide(
                      color: scheme.outlineVariant.withValues(alpha: .6),
                    ),
                  ),
            clipBehavior: Clip.antiAlias,
            child: SafeArea(
              top: false,
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  if (commands.isNotEmpty)
                    _SuggestionList(
                      children: [
                        for (final (i, cmd) in commands.indexed)
                          ListTile(
                            key: i == _highlight ? _highlightKey : null,
                            dense: true,
                            selected: i == _highlight,
                            title: Text(
                              '/${cmd['name']}',
                              style: const TextStyle(fontFamily: 'monospace'),
                            ),
                            subtitle: Text(
                              '${cmd['description'] ?? ''}',
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                            ),
                            onTap: () => _pickCommand(cmd),
                          ),
                      ],
                    )
                  else if (_mentioning)
                    _SuggestionList(children: _fileTiles(scheme)),
                  if (editing)
                    _EditBanner(
                      replace: AppScope.of(context).editReplace,
                      busy: c.submittingEdit,
                      onReplace: c.submittingEdit
                          ? null
                          : (value) => unawaited(
                              AppScope.read(context).setEditReplace(value),
                            ),
                      onCancel: c.submittingEdit ? null : c.cancelEdit,
                    ),
                  if (!(compact && keyboard)) ConfigBar(controller: c),
                  if (_hasImageCommand &&
                      RegExp(r'^/(?:image|畫圖)\s', caseSensitive: false).hasMatch(_text.text.trimLeft()))
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
                      child: Text(
                        '送出即生圖 1 張，可能計費。附上的相片會傳給生圖服務。',
                        style: Theme.of(context).textTheme.bodySmall?.copyWith(color: scheme.onSurfaceVariant),
                      ),
                    ),
                  if (_readingImages > 0 && _fileUpload == null)
                    const LinearProgressIndicator(),
                  if (_fileUpload case final progress?)
                    _UploadProgress(upload: progress),
                  if (c.memories.isNotEmpty && !editing)
                    Padding(
                      padding: const EdgeInsets.fromLTRB(12, 8, 12, 0),
                      child: Wrap(spacing: 6, runSpacing: 4, children: [
                        for (final m in c.memories)
                          InputChip(
                            avatar: Icon(m.isConversation ? Icons.forum_outlined : Icons.lightbulb_outline_rounded, size: 16),
                            label: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 200), child: Text(m.title, maxLines: 1, overflow: TextOverflow.ellipsis)),
                            deleteButtonTooltipMessage: tr('移除', 'Remove'),
                            onDeleted: () => setState(() => c.memories.remove(m)),
                          ),
                      ]),
                    ),
                  if (_images.isNotEmpty ||
                      _uploads.isNotEmpty ||
                      (editing && c.editKeep.isNotEmpty))
                    SizedBox(
                      height: compact ? 48 : 72,
                      child: ListView(
                        scrollDirection: Axis.horizontal,
                        padding: const EdgeInsets.symmetric(
                          horizontal: 12,
                          vertical: 6,
                        ),
                        children: [
                          if (editing)
                            for (final block in c.editKeep)
                              Padding(
                                padding: const EdgeInsets.only(right: 8),
                                child: _KeptAttachment(
                                  block: block,
                                  compact: compact,
                                  onRemove: c.submittingEdit
                                      ? null
                                      : () => setState(
                                          () => c.editKeep.remove(block),
                                        ),
                                ),
                              ),
                          for (final upload in _uploads)
                            Padding(
                              padding: const EdgeInsets.only(right: 8),
                              child: _UploadChip(
                                upload: upload,
                                compact: compact,
                                onRemove: () =>
                                    setState(() => _uploads.remove(upload)),
                              ),
                            ),
                          for (final img in _images)
                            Padding(
                              padding: const EdgeInsets.only(right: 8),
                              child: Stack(
                                children: [
                                  ClipRRect(
                                    borderRadius: BorderRadius.circular(
                                      CodeawRadii.md,
                                    ),
                                    child: Image.memory(
                                      img.bytes,
                                      width: 60,
                                      height: 60,
                                      fit: BoxFit.cover,
                                    ),
                                  ),
                                  Positioned(
                                    right: -10,
                                    top: -10,
                                    child: IconButton(
                                      iconSize: 16,
                                      tooltip: '移除圖片',
                                      icon: const Icon(Icons.cancel_rounded),
                                      onPressed: () =>
                                          setState(() => _images.remove(img)),
                                    ),
                                  ),
                                ],
                              ),
                            ),
                        ],
                      ),
                    ),
                  if (_showRecentPhotos && _supportsImages)
                    _RecentPhotosStrip(
                      selected: {
                        for (final e in _recentPicked.entries)
                          if (_images.contains(e.value)) e.key,
                      },
                      onPick: _toggleRecentPhoto,
                      onClose: () => setState(() => _showRecentPhotos = false),
                      onMore: () {
                        setState(() => _showRecentPhotos = false);
                        unawaited(_pickImages(ImageSource.gallery));
                      },
                    ),
                  Padding(
                    padding: const EdgeInsets.fromLTRB(4, 4, 10, 10),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.end,
                      children: [
                        if (attachments.isNotEmpty)
                          _AttachButton(
                            controller: _attachMenu,
                            actions: attachments,
                            stripOpen: _showRecentPhotos,
                            onLongPress: _supportsImages ? _toggleRecentPhotos : null,
                            onCloseStrip: () => setState(() => _showRecentPhotos = false),
                          )
                        else
                          const SizedBox(width: 8),
                        Expanded(
                          child: Focus(
                            canRequestFocus: false,
                            skipTraversal: true,
                            onKeyEvent: _onKey,
                            child: TextField(
                              controller: _text,
                              focusNode: _focus,
                              minLines: 1,
                              maxLines: compact ? 2 : 6,
                              onTapOutside: (_) => _dismissKeyboard(),
                              textInputAction: TextInputAction.newline,
                              contentInsertionConfiguration: _supportsImages
                                  ? ContentInsertionConfiguration(
                                      allowedMimeTypes:
                                          ClipboardImage.mimeTypes,
                                      onContentInserted: _insertKeyboardImage,
                                    )
                                  : null,
                              decoration: InputDecoration(
                                // What sending does now; `@` and `/` are in the + menu.
                                hintText: editing
                                    ? '修改訊息'
                                    : running
                                    ? (agent?.steering ?? false
                                          ? '補充指示'
                                          : '排入下一則')
                                    : '輸入訊息',
                                hintMaxLines: 1,
                                filled: true,
                                fillColor:
                                    Theme.of(context).brightness ==
                                        Brightness.dark
                                    ? scheme.surfaceContainer
                                    : scheme.surfaceContainerLowest,
                                isDense: true,
                                contentPadding: const EdgeInsets.symmetric(
                                  horizontal: 16,
                                  vertical: 11,
                                ),
                                border: OutlineInputBorder(
                                  borderRadius: BorderRadius.circular(
                                    CodeawRadii.xl - 2,
                                  ),
                                  borderSide: BorderSide(
                                    color: scheme.outlineVariant,
                                  ),
                                ),
                                enabledBorder: OutlineInputBorder(
                                  borderRadius: BorderRadius.circular(
                                    CodeawRadii.xl - 2,
                                  ),
                                  borderSide: BorderSide(
                                    color: scheme.outlineVariant,
                                  ),
                                ),
                                focusedBorder: OutlineInputBorder(
                                  borderRadius: BorderRadius.circular(
                                    CodeawRadii.xl - 2,
                                  ),
                                  borderSide: BorderSide(
                                    color: scheme.primary.withValues(alpha: .7),
                                    width: 1.2,
                                  ),
                                ),
                              ),
                            ),
                          ),
                        ),
                        const SizedBox(width: 6),
                        if (_focus.hasFocus && keyboard)
                          IconButton(
                            tooltip: '收起鍵盤',
                            icon: const Icon(Icons.keyboard_hide_rounded),
                            onPressed: _dismissKeyboard,
                          ),
                        if (running)
                          Padding(
                            padding: const EdgeInsets.only(right: 4),
                            child: IconButton.filledTonal(
                              tooltip: '停止',
                              icon: const Icon(Icons.stop_rounded),
                              onPressed: c.cancel,
                            ),
                          ),
                        TooltipTheme(
                          data: const TooltipThemeData(
                            triggerMode: TooltipTriggerMode.manual,
                          ),
                          child: GestureDetector(
                            onLongPress: canSend && running && !editing
                                ? () => _send(queue: true)
                                : null,
                            child: IconButton.filled(
                              style: IconButton.styleFrom(
                                shape: const CircleBorder(),
                                // The theme's icon colour would otherwise
                                // replace the filled button's own.
                                foregroundColor: scheme.onPrimary,
                                disabledBackgroundColor:
                                    scheme.surfaceContainerHighest,
                                disabledForegroundColor: scheme.outline,
                              ),
                              tooltip: editing
                                  ? '送出編輯'
                                  : running
                                  ? '送出（長按＝排隊）'
                                  : '送出',
                              icon: Icon(
                                editing
                                    ? Icons.call_split_rounded
                                    : Icons.arrow_upward_rounded,
                              ),
                              onPressed: canSend ? _send : null,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// Shown while a sent message is edited: how the edit is applied and what it keeps.
class _EditBanner extends StatelessWidget {
  const _EditBanner({
    required this.replace,
    required this.busy,
    required this.onReplace,
    required this.onCancel,
  });
  final bool replace;
  final bool busy;
  final ValueChanged<bool>? onReplace;
  final VoidCallback? onCancel;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final style = TextStyle(fontSize: 12, color: scheme.onSurfaceVariant);
    // A neutral surface, so the selected segment's container color stands out.
    return Material(
      color: scheme.surfaceContainerHigh,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 2, 4, 8),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: [
            Row(
              children: [
                Icon(Icons.edit_outlined, size: 16, color: scheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    '編輯已送出的訊息',
                    style: TextStyle(fontWeight: FontWeight.w600, color: scheme.onSurface),
                  ),
                ),
                if (busy)
                  const SizedBox.square(
                    dimension: 16,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  ),
                IconButton(
                  tooltip: '取消編輯',
                  icon: const Icon(Icons.close_rounded, size: 18),
                  onPressed: onCancel,
                ),
              ],
            ),
            SegmentedButton<bool>(
              showSelectedIcon: false,
              style: const ButtonStyle(visualDensity: VisualDensity.compact),
              segments: const [
                ButtonSegment(
                  value: false,
                  icon: Icon(Icons.call_split_rounded, size: 16),
                  label: Text('另開分支'),
                ),
                ButtonSegment(
                  value: true,
                  icon: Icon(Icons.swap_horiz_rounded, size: 16),
                  label: Text('取代原對話'),
                ),
              ],
              selected: {replace},
              onSelectionChanged: onReplace == null ? null : (value) => onReplace!(value.first),
            ),
            const SizedBox(height: 6),
            Text(
              replace
                  ? '原聊天會從 Codeaw 移除。電腦上的檔案變更不會還原。'
                  : '原聊天保留。電腦上的檔案變更不會還原。',
              style: style,
            ),
          ],
        ),
      ),
    );
  }
}

/// An image or file from the edited message that is sent again unless removed.
class _KeptAttachment extends StatelessWidget {
  const _KeptAttachment({required this.block, required this.compact, required this.onRemove});
  final Map<String, dynamic> block;
  final bool compact;
  final VoidCallback? onRemove;

  @override
  Widget build(BuildContext context) {
    final size = compact ? 36.0 : 60.0;
    return Stack(
      children: [
        if (block['type'] == 'image')
          SizedBox(
            width: size,
            height: size,
            child: BlockImage(block, maxHeight: size),
          )
        else
          SizedBox(height: size, child: Center(child: MentionChip(block))),
        Positioned(
          right: -10,
          top: -10,
          child: IconButton(
            iconSize: 16,
            tooltip: '移除附件',
            icon: const Icon(Icons.cancel_rounded),
            onPressed: onRemove,
          ),
        ),
      ],
    );
  }
}

/// Picked `@` mentions are drawn in the accent color: they are sent as file links.
class _ComposerTextController extends TextEditingController {
  _ComposerTextController(this._mentions);
  final Iterable<String> Function() _mentions;

  @override
  TextSpan buildTextSpan({
    required BuildContext context,
    TextStyle? style,
    required bool withComposing,
  }) {
    final ranges = mentionRanges(text, _mentions());
    if (ranges.isEmpty) {
      return super.buildTextSpan(
        context: context,
        style: style,
        withComposing: withComposing,
      );
    }
    final accent = TextStyle(
      color: Theme.of(context).colorScheme.primary,
      fontWeight: FontWeight.w600,
    );
    final composing = withComposing && value.isComposingRangeValid
        ? value.composing
        : TextRange.empty;
    final cuts = {
      0,
      text.length,
      for (final r in ranges) ...[r.start, r.end],
      if (!composing.isCollapsed) ...[composing.start, composing.end],
    }.toList()..sort();
    final children = <TextSpan>[];
    for (var i = 0; i + 1 < cuts.length; i++) {
      final (start, end) = (cuts[i], cuts[i + 1]);
      final mention = ranges.any((r) => r.start <= start && end <= r.end);
      final composed =
          !composing.isCollapsed &&
          composing.start <= start &&
          end <= composing.end;
      children.add(
        TextSpan(
          text: text.substring(start, end),
          style: (mention ? accent : const TextStyle()).copyWith(
            decoration: composed ? TextDecoration.underline : null,
          ),
        ),
      );
    }
    return TextSpan(style: style, children: children);
  }
}

class _AttachAction {
  const _AttachAction(this.icon, this.label, this.onSelected, {this.shortcut});
  final IconData icon;
  final String label;
  final VoidCallback onSelected;

  /// The character that starts the same action from the keyboard.
  final String? shortcut;
}

/// "+" opens its menu above itself, leaving the text field and keyboard uncovered.
class _AttachButton extends StatelessWidget {
  const _AttachButton({required this.controller, required this.actions, this.onLongPress, this.stripOpen = false, this.onCloseStrip});
  final MenuController controller;

  /// `null` separates groups.
  final List<_AttachAction?> actions;

  /// Long-press: the recent-photos strip. While it is open, a tap closes it.
  final VoidCallback? onLongPress;
  final bool stripOpen;
  final VoidCallback? onCloseStrip;

  @override
  Widget build(BuildContext context) {
    return RawMenuAnchor(
      controller: controller,
      overlayBuilder: (context, info) =>
          _AttachMenu(info: info, controller: controller, actions: actions),
      builder: (context, controller, _) => TooltipTheme(
        // A long press opens the photo strip, not the tooltip.
        data: const TooltipThemeData(triggerMode: TooltipTriggerMode.manual),
        child: GestureDetector(
          onLongPress: onLongPress,
          child: IconButton(
            tooltip: '附加',
            isSelected: controller.isOpen || stripOpen,
            icon: const Icon(Icons.add_rounded),
            selectedIcon: const Icon(Icons.close_rounded),
            onPressed: () => stripOpen
                ? onCloseStrip?.call()
                : controller.isOpen
                ? controller.close()
                : controller.open(),
          ),
        ),
      ),
    );
  }
}

class _AttachMenu extends StatelessWidget {
  const _AttachMenu({
    required this.info,
    required this.controller,
    required this.actions,
  });
  final RawMenuOverlayInfo info;
  final MenuController controller;
  final List<_AttachAction?> actions;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final anchor = info.anchorRect;
    final width = math.min(260.0, info.overlaySize.width - 16);
    final top = MediaQuery.paddingOf(context).top + 8;
    return Positioned(
      left: anchor.left.clamp(
        8.0,
        math.max(8.0, info.overlaySize.width - width - 8),
      ),
      bottom: info.overlaySize.height - anchor.top + 6,
      width: width,
      child: TapRegion(
        groupId: info.tapRegionGroupId,
        onTapOutside: (_) => controller.close(),
        child: TweenAnimationBuilder<double>(
          tween: Tween(begin: 0, end: 1),
          duration: const Duration(milliseconds: 150),
          curve: Curves.easeOutCubic,
          builder: (context, t, child) => Opacity(
            opacity: t,
            child: Transform.translate(
              offset: Offset(0, 8 * (1 - t)),
              child: child,
            ),
          ),
          child: Material(
            elevation: 3,
            color: scheme.surfaceContainerHigh,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(CodeawRadii.lg),
              side: BorderSide(
                color: scheme.outlineVariant.withValues(alpha: .6),
              ),
            ),
            clipBehavior: Clip.antiAlias,
            child: ConstrainedBox(
              constraints: BoxConstraints(
                maxHeight: math.max(120, anchor.top - 6 - top),
              ),
              child: SingleChildScrollView(
                padding: const EdgeInsets.symmetric(vertical: 6),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    for (final action in actions)
                      if (action == null)
                        const Divider(height: 9, indent: 12, endIndent: 12)
                      else
                        MenuItemButton(
                          requestFocusOnHover: false,
                          leadingIcon: Icon(action.icon),
                          trailingIcon: action.shortcut == null
                              ? null
                              : Text(
                                  action.shortcut!,
                                  style: TextStyle(
                                    color: scheme.outline,
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                          onPressed: () {
                            controller.close();
                            action.onSelected();
                          },
                          child: Text(action.label),
                        ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// A file on its way to the bridge ([file] is null), or stored there.
class _Upload {
  _Upload(this.name, this.size);
  final String name;
  final int size;
  Map<String, dynamic>? file;
}

class _UploadChip extends StatelessWidget {
  const _UploadChip({
    required this.upload,
    required this.onRemove,
    this.compact = false,
  });
  final _Upload upload;
  final VoidCallback onRemove;
  final bool compact;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Stack(
      children: [
        Container(
          height: compact ? 36 : 60,
          constraints: const BoxConstraints(maxWidth: 200),
          padding: EdgeInsets.fromLTRB(
            10,
            compact ? 4 : 8,
            22,
            compact ? 4 : 8,
          ),
          decoration: BoxDecoration(
            color: scheme.surfaceContainerHigh,
            borderRadius: BorderRadius.circular(CodeawRadii.md),
            border: Border.all(
              color: scheme.outlineVariant.withValues(alpha: .7),
            ),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (upload.file == null)
                const SizedBox.square(
                  dimension: 20,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              else
                Icon(fileIcon(upload.name), size: 22, color: scheme.primary),
              const SizedBox(width: 8),
              Flexible(
                child: Column(
                  mainAxisAlignment: MainAxisAlignment.center,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      upload.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 13,
                        fontWeight: FontWeight.w500,
                      ),
                    ),
                    if (!compact)
                      Text(
                        upload.file == null ? '上傳中…' : formatBytes(upload.size),
                        style: TextStyle(
                          fontSize: 11.5,
                          color: scheme.onSurfaceVariant,
                        ),
                      ),
                  ],
                ),
              ),
            ],
          ),
        ),
        Positioned(
          right: -10,
          top: -10,
          child: IconButton(
            iconSize: 16,
            tooltip: '移除檔案',
            icon: const Icon(Icons.cancel_rounded),
            onPressed: onRemove,
          ),
        ),
      ],
    );
  }
}

class _SuggestionList extends StatelessWidget {
  const _SuggestionList({required this.children});
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => ConstrainedBox(
    constraints: const BoxConstraints(maxHeight: 220),
    child: ListView(
      shrinkWrap: true,
      padding: EdgeInsets.zero,
      children: children,
    ),
  );
}

/// Preserve Flutter's selection, text paste and undo behavior when there is no image.
class _ImagePasteAction extends Action<PasteTextIntent> {
  _ImagePasteAction({required this.canPasteImage, required this.pasteImage});
  final bool Function() canPasteImage;
  final Future<bool> Function() pasteImage;

  @override
  bool consumesKey(PasteTextIntent intent) =>
      canPasteImage() || (callingAction?.consumesKey(intent) ?? false);

  @override
  Object? invoke(PasteTextIntent intent) {
    final fallback = callingAction;
    if (!canPasteImage()) return fallback?.invoke(intent);
    unawaited(
      pasteImage().then((handled) {
        if (!handled) fallback?.invoke(intent);
      }),
    );
    return null;
  }
}

/// Chips for the session's config options (mode, model, reasoning…), plus context usage.
class ConfigBar extends StatelessWidget {
  const ConfigBar({super.key, required this.controller});
  final SessionController controller;

  @override
  Widget build(BuildContext context) {
    final options = controller.configOptions;
    final usage = controller.timeline.usage;
    final showAutoAccept = controller.client.supportsAutoAccept;
    if (options.isEmpty && usage == null && !showAutoAccept) {
      return const SizedBox.shrink();
    }
    final scheme = Theme.of(context).colorScheme;
    final autoMode = controller.effectiveAutoAccept;
    final autoActive = autoMode != AutoAcceptMode.off;
    final autoAccent = autoMode == AutoAcceptMode.all
        ? scheme.warning
        : scheme.primary;
    return SizedBox(
      height: 42,
      child: ListView(
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.fromLTRB(10, 6, 10, 2),
        children: [
          for (final o in options)
            Padding(
              padding: const EdgeInsets.only(right: 6),
              child: o.type == 'boolean'
                  ? FilterChip(
                      visualDensity: VisualDensity.compact,
                      shape: const StadiumBorder(),
                      label: Text(controller.agentId == 'companion' && o.id == 'fast' ? '快速' : o.name, style: const TextStyle(fontSize: 12)),
                      selected: o.currentValue == true,
                      onSelected: (v) => controller.setConfig(o, v),
                    )
                  : ActionChip(
                      visualDensity: VisualDensity.compact,
                      backgroundColor: scheme.surfaceContainerHigh.withValues(
                        alpha: .7,
                      ),
                      side: BorderSide.none,
                      shape: const StadiumBorder(),
                      avatar: o.category == 'model'
                          ? AgentAvatar(agentId: controller.agentId, size: 18)
                          : Icon(
                              _categoryIcon(o),
                              size: 15,
                              color: scheme.onSurfaceVariant,
                            ),
                      labelPadding: const EdgeInsets.only(left: 2, right: 4),
                      label: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text(
                            controller.agentId == 'companion' && o.id == 'model' && o.currentLabel == o.currentValue
                                ? companionModelLabel(o.currentLabel)
                                : o.currentLabel,
                            style: const TextStyle(
                              fontSize: 12,
                              fontWeight: FontWeight.w500,
                            ),
                          ),
                          const SizedBox(width: 3),
                          Icon(
                            Icons.keyboard_arrow_down_rounded,
                            size: 13,
                            color: scheme.outline,
                          ),
                        ],
                      ),
                      onPressed: () => _pickValue(context, o),
                    ),
            ),
          if (showAutoAccept)
            Padding(
              padding: const EdgeInsets.only(right: 6),
              child: ActionChip(
                key: const ValueKey('auto-accept-chip'),
                visualDensity: VisualDensity.compact,
                backgroundColor: autoActive
                    ? Color.alphaBlend(
                        autoAccent.withValues(alpha: .16),
                        scheme.surfaceContainerHigh,
                      )
                    : scheme.surfaceContainerHigh.withValues(alpha: .7),
                side: autoActive
                    ? BorderSide(color: autoAccent.withValues(alpha: .45))
                    : BorderSide.none,
                shape: const StadiumBorder(),
                avatar: Icon(
                  autoActive ? Icons.bolt_rounded : Icons.bolt_outlined,
                  size: 15,
                  color: autoActive ? autoAccent : scheme.onSurfaceVariant,
                ),
                labelPadding: const EdgeInsets.only(left: 2, right: 4),
                label: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      autoActive ? '自動：${autoMode.shortLabel}' : '自動：關',
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w500,
                        color: autoActive ? autoAccent : null,
                      ),
                    ),
                    const SizedBox(width: 3),
                    Icon(
                      Icons.keyboard_arrow_down_rounded,
                      size: 13,
                      color: autoActive ? autoAccent : scheme.outline,
                    ),
                  ],
                ),
                onPressed: () => _pickAutoAccept(context),
              ),
            ),
          if (usage != null &&
              usage['size'] is num &&
              (usage['size'] as num) > 0)
            Center(
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 6),
                child: Text(
                  '${compactTokens(usage['used'] as num? ?? 0)}/${compactTokens(usage['size'] as num)}'
                  '${usage['cost'] is Map ? ' · \$${((usage['cost'] as Map)['amount'] as num?)?.toStringAsFixed(2) ?? ''}' : ''}',
                  style: TextStyle(
                    fontSize: 11.5,
                    color: scheme.outline,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }

  IconData _categoryIcon(ConfigOption option) =>
      option.id == 'collaboration_mode'
      ? Icons.route_outlined
      : switch (option.category) {
          'mode' => Icons.shield_outlined,
          'model' => Icons.memory_rounded,
          'thought_level' => Icons.psychology_outlined,
          'model_config' => Icons.tune_rounded,
          _ => Icons.settings_outlined,
        };

  Future<void> _pickValue(BuildContext context, ConfigOption o) async {
    final manual = codexManualApprovalOption(controller, o);
    final picked = await showAdaptiveSheet<String>(
      context: context,
      builder: (ctx) => _OptionSheet(
        option: o,
        agentId: controller.agentId,
        icon: _categoryIcon(o),
        note: manual == null
            ? null
            : '「${o.currentLabel}」不會詢問。要親自處理核准請求，請選「${manual.name}」。',
      ),
    );
    if (picked != null && picked != '${o.currentValue}') {
      await controller.setConfig(o, picked);
    }
  }

  Future<void> _pickAutoAccept(BuildContext context) async {
    final inherited = controller.inheritedAutoAccept;
    final picked = await showAutoAcceptSheet(
      context,
      title: 'Bridge 自動接受',
      subtitle: '由電腦 Bridge 直接回應權限請求，手機離線或背景時也會生效；不會更改 Agent 沙箱，也不會自動回答提問。',
      selected: controller.autoAcceptOverride,
      inheritLabel: '跟隨預設（${inherited.label}）',
      inheritSummary: '套用電腦設定的 Agent 預設或全域預設',
    );
    if (picked != null && picked.mode != controller.autoAcceptOverride) {
      await controller.setAutoAccept(picked.mode);
    }
  }
}

/// The choices of one config option: the current one marked, each with its
/// summary and price on their own lines rather than one dotted string.
class _OptionSheet extends StatelessWidget {
  const _OptionSheet({
    required this.option,
    required this.agentId,
    required this.icon,
    this.note,
  });
  final ConfigOption option;
  final String agentId;
  final IconData icon;
  final String? note;

  bool get _model => option.category == 'model' || option.id == 'model';

  Future<void> _custom(BuildContext context) async {
    final value = await showDialog<String>(
      context: context,
      builder: (_) => _CustomModelDialog(
        currentValue: option.currentValue as String? ?? '',
      ),
    );
    if (context.mounted && value != null) Navigator.pop(context, value);
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    if (_model && agentId == 'companion') {
      return CompanionModelPicker(option: option, custom: () => _custom(context));
    }
    final values = option.values;
    final current = '${option.currentValue}';
    final custom = _model &&
        option.currentValue is String &&
        current.isNotEmpty &&
        !values.any((v) => v.value == current);
    return SafeArea(
      child: ConstrainedBox(
        constraints: BoxConstraints(
          maxHeight: MediaQuery.sizeOf(context).height * .75,
        ),
        child: ListView(
          shrinkWrap: true,
          padding: const EdgeInsets.fromLTRB(12, 0, 12, 12),
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(8, 0, 8, 12),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Container(
                    width: 36,
                    height: 36,
                    alignment: Alignment.center,
                    decoration: BoxDecoration(
                      color: scheme.surfaceContainerHigh,
                      borderRadius: BorderRadius.circular(CodeawRadii.sm + 2),
                    ),
                    child: _model
                        ? AgentAvatar(agentId: agentId, size: 22)
                        : Icon(icon, size: 19, color: scheme.onSurfaceVariant),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(option.name, style: theme.textTheme.titleMedium),
                        if (option.description case final String description)
                          Padding(
                            padding: const EdgeInsets.only(top: 2),
                            child: Text(
                              description,
                              style: TextStyle(
                                fontSize: 13,
                                height: 1.35,
                                color: scheme.onSurfaceVariant,
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
            if (note case final String note)
              Container(
                margin: const EdgeInsets.fromLTRB(4, 0, 4, 10),
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                decoration: BoxDecoration(
                  color: scheme.warning.withValues(alpha: .1),
                  borderRadius: BorderRadius.circular(CodeawRadii.md),
                ),
                child: Text(
                  note,
                  style: TextStyle(fontSize: 13, height: 1.4, color: scheme.onSurface),
                ),
              ),
            if (custom)
              _OptionRow(
                name: current,
                summary: '自訂模型',
                selected: true,
                onTap: () => Navigator.pop(context),
              ),
            for (var i = 0; i < values.length; i++) ...[
              if (values[i].group != null &&
                  (i == 0 || values[i - 1].group != values[i].group))
                Padding(
                  padding: const EdgeInsets.fromLTRB(12, 14, 12, 4),
                  child: Text(
                    values[i].group!,
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w500,
                      color: scheme.onSurfaceVariant,
                    ),
                  ),
                ),
              _OptionRow.of(
                values[i],
                selected: values[i].value == current,
                onTap: () => Navigator.pop(context, values[i].value),
              ),
            ],
            if (_model) ...[
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
                child: Divider(height: 1, color: scheme.outlineVariant),
              ),
              _OptionRow(
                name: '自訂模型名稱',
                leading: Icons.edit_outlined,
                selected: false,
                onTap: () => _custom(context),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class _OptionRow extends StatelessWidget {
  const _OptionRow({
    required this.name,
    required this.selected,
    required this.onTap,
    this.summary,
    this.price,
    this.leading,
  });

  /// Agents pack a choice's description as "Name · summary · price": the name
  /// repeats the title, and the price reads better on its own line.
  factory _OptionRow.of(
    ConfigValue value, {
    required bool selected,
    required VoidCallback onTap,
  }) {
    final parts = (value.description ?? '')
        .split(' · ')
        .map((p) => p.trim())
        .where((p) => p.isNotEmpty)
        .toList();
    if (parts.length > 1 && parts.first == value.name) parts.removeAt(0);
    final at = parts.indexWhere((p) => RegExp(r'^\$\d').hasMatch(p));
    final price = at < 0 ? null : parts.removeAt(at);
    return _OptionRow(
      name: value.name,
      summary: parts.isEmpty ? null : parts.join(' · '),
      price: price,
      selected: selected,
      onTap: onTap,
    );
  }

  final String name;
  final String? summary;
  final String? price;
  final IconData? leading;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final dark = Theme.of(context).brightness == Brightness.dark;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 2),
      child: Semantics(
        selected: selected,
        button: true,
        child: Material(
          color: selected
              ? scheme.secondaryContainer.withValues(alpha: dark ? .55 : .75)
              : Colors.transparent,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(CodeawRadii.md),
          ),
          clipBehavior: Clip.antiAlias,
          child: InkWell(
            onTap: onTap,
            child: Padding(
              padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
              child: Row(
                children: [
                  if (leading != null) ...[
                    Icon(leading, size: 20, color: scheme.onSurfaceVariant),
                    const SizedBox(width: 12),
                  ],
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          name,
                          style: TextStyle(
                            fontSize: 15,
                            height: 1.3,
                            fontWeight:
                                selected ? FontWeight.w600 : FontWeight.w500,
                            color: scheme.onSurface,
                          ),
                        ),
                        if (summary != null)
                          Padding(
                            padding: const EdgeInsets.only(top: 2),
                            child: Text(
                              summary!,
                              maxLines: 3,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: 13,
                                height: 1.35,
                                color: scheme.onSurfaceVariant,
                              ),
                            ),
                          ),
                        if (price != null)
                          Padding(
                            padding: const EdgeInsets.only(top: 3),
                            child: Text(
                              price!,
                              style: TextStyle(
                                fontSize: 12,
                                height: 1.3,
                                color: scheme.outline,
                                fontFeatures: const [
                                  FontFeature.tabularFigures(),
                                ],
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                  const SizedBox(width: 12),
                  SizedBox(
                    width: 22,
                    child: selected
                        ? Icon(Icons.check_rounded, size: 20, color: scheme.primary)
                        : null,
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _CustomModelDialog extends StatefulWidget {
  const _CustomModelDialog({required this.currentValue});
  final String currentValue;

  @override
  State<_CustomModelDialog> createState() => _CustomModelDialogState();
}

class _CustomModelDialogState extends State<_CustomModelDialog> {
  late final TextEditingController _text;

  @override
  void initState() {
    super.initState();
    _text = TextEditingController(text: widget.currentValue)
      ..selection = TextSelection(
        baseOffset: 0,
        extentOffset: widget.currentValue.length,
      );
  }

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  void _submit() {
    final value = _text.text.trim();
    if (value.isNotEmpty) Navigator.pop(context, value);
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: const Text('自訂模型名稱'),
    scrollable: true,
    content: SizedBox(
      width: 400,
      child: TextField(
        controller: _text,
        autofocus: true,
        autocorrect: false,
        enableSuggestions: false,
        textInputAction: TextInputAction.done,
        decoration: const InputDecoration(labelText: '模型 ID'),
        onSubmitted: (_) => _submit(),
      ),
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: const Text('取消'),
      ),
      ValueListenableBuilder<TextEditingValue>(
        valueListenable: _text,
        builder: (context, value, _) => FilledButton(
          onPressed: value.text.trim().isEmpty ? null : _submit,
          child: const Text('套用'),
        ),
      ),
    ],
  );
}

/// The newest gallery photos above the composer (long-press "+"). A tap attaches a
/// photo, another tap removes it again.
class _RecentPhotosStrip extends StatefulWidget {
  const _RecentPhotosStrip({required this.selected, required this.onPick, required this.onClose, required this.onMore});
  final Set<String> selected;
  final Future<void> Function(RecentPhoto photo) onPick;
  final VoidCallback onClose;
  final VoidCallback onMore;

  @override
  State<_RecentPhotosStrip> createState() => _RecentPhotosStripState();
}

class _RecentPhotosStripState extends State<_RecentPhotosStrip> {
  late Future<(RecentPhotosAccess, List<RecentPhoto>)> _load = loadRecentPhotos();
  final _thumbs = <String, Future<Uint8List?>>{};

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    const height = 104.0;
    return SizedBox(
      height: height + 12,
      child: FutureBuilder(
        future: _load,
        builder: (context, snap) {
          final (access, photos) = snap.data ?? (RecentPhotosAccess.granted, const <RecentPhoto>[]);
          Widget tile({required Widget child, VoidCallback? onTap, String? label}) => Padding(
                padding: const EdgeInsets.only(right: 8),
                child: Semantics(
                  button: true,
                  label: label,
                  child: Material(
                    color: scheme.surfaceContainerHigh,
                    borderRadius: BorderRadius.circular(CodeawRadii.lg),
                    clipBehavior: Clip.antiAlias,
                    child: InkWell(onTap: onTap, child: SizedBox(width: height, height: height, child: child)),
                  ),
                ),
              );
          final children = <Widget>[
            tile(label: '關閉', onTap: widget.onClose, child: Icon(Icons.close_rounded, color: scheme.onSurfaceVariant)),
            if (snap.connectionState != ConnectionState.done)
              tile(child: const Center(child: SizedBox.square(dimension: 22, child: CircularProgressIndicator(strokeWidth: 2)))),
            if (snap.hasError || access == RecentPhotosAccess.denied)
              tile(
                label: '允許存取相簿',
                onTap: () async {
                  await openPhotoSettings();
                  if (mounted) setState(() => _load = loadRecentPhotos());
                },
                child: Padding(
                  padding: const EdgeInsets.all(8),
                  child: Column(mainAxisAlignment: MainAxisAlignment.center, children: [
                    Icon(Icons.photo_library_outlined, color: scheme.primary),
                    const SizedBox(height: 4),
                    Text('允許存取相簿', textAlign: TextAlign.center, style: TextStyle(fontSize: 11.5, color: scheme.onSurfaceVariant)),
                  ]),
                ),
              ),
            for (final photo in photos)
              tile(
                label: widget.selected.contains(photo.id) ? '已選的照片' : '照片',
                onTap: () => widget.onPick(photo),
                child: Stack(fit: StackFit.expand, children: [
                  FutureBuilder(
                    future: _thumbs[photo.id] ??= photo.thumbnail(),
                    builder: (context, thumb) => thumb.data == null
                        ? const SizedBox.shrink()
                        : Image.memory(thumb.data!, fit: BoxFit.cover, gaplessPlayback: true),
                  ),
                  if (widget.selected.contains(photo.id)) ...[
                    ColoredBox(color: scheme.primary.withValues(alpha: .25)),
                    Positioned(
                      right: 6,
                      top: 6,
                      child: Icon(Icons.check_circle_rounded, color: scheme.primary, shadows: const [Shadow(blurRadius: 4, color: Colors.black38)]),
                    ),
                  ],
                ]),
              ),
            if (snap.connectionState == ConnectionState.done)
              tile(
                label: '更多照片',
                onTap: widget.onMore,
                child: Column(mainAxisAlignment: MainAxisAlignment.center, children: [
                  Icon(Icons.photo_library_outlined, color: scheme.onSurfaceVariant),
                  const SizedBox(height: 4),
                  Text(access == RecentPhotosAccess.limited ? '選更多' : '所有照片', style: TextStyle(fontSize: 11.5, color: scheme.onSurfaceVariant)),
                ]),
              ),
          ];
          return ListView(
            scrollDirection: Axis.horizontal,
            padding: const EdgeInsets.fromLTRB(12, 8, 4, 4),
            children: children,
          );
        },
      ),
    );
  }
}
