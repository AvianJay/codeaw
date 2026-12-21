import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:xterm/xterm.dart';

import '../common/session_input.dart';

class TerminalSurface extends StatefulWidget {
  const TerminalSurface({
    super.key,
    required this.terminal,
    required this.canInput,
  });

  final Terminal terminal;
  final bool canInput;

  @override
  State<TerminalSurface> createState() => _TerminalSurfaceState();
}

class _TerminalSurfaceState extends State<TerminalSurface> {
  // xterm paints selection over the glyphs. Its default grey obscures text.
  static const _base = TerminalThemes.defaultTheme;
  static final _theme = TerminalTheme(
    selection: const Color(0x554B79EB),
    cursor: _base.cursor,
    foreground: _base.foreground,
    background: _base.background,
    black: _base.black,
    white: _base.white,
    red: _base.red,
    green: _base.green,
    yellow: _base.yellow,
    blue: _base.blue,
    magenta: _base.magenta,
    cyan: _base.cyan,
    brightBlack: _base.brightBlack,
    brightRed: _base.brightRed,
    brightGreen: _base.brightGreen,
    brightYellow: _base.brightYellow,
    brightBlue: _base.brightBlue,
    brightMagenta: _base.brightMagenta,
    brightCyan: _base.brightCyan,
    brightWhite: _base.brightWhite,
    searchHitBackground: _base.searchHitBackground,
    searchHitBackgroundCurrent: _base.searchHitBackgroundCurrent,
    searchHitForeground: _base.searchHitForeground,
  );

  final _view = GlobalKey<TerminalViewState>();
  final _focus = FocusNode();
  final _imeFocus = FocusNode();
  final _selection = TerminalController();
  final _scroll = ScrollController();
  bool _ctrl = false, _alt = false, _ime = false;
  PointerDownEvent? _tap;
  BufferRange? _beforeTap;
  Offset _dragOffset = Offset.zero;
  Offset _dragLocation = Offset.zero;
  Timer? _edgeScroll;
  bool _selectionUpdatePending = false;
  bool _hasSelection = false;

  Terminal get _terminal => widget.terminal;
  bool get _mobile =>
      defaultTargetPlatform == TargetPlatform.android ||
      defaultTargetPlatform == TargetPlatform.iOS;

  @override
  void initState() {
    super.initState();
    _selection.addListener(() => _hasSelection = _selection.selection != null);
    _terminal.addListener(_terminalChanged);
  }

  // Anchors move on reflow and can be evicted from the scrollback. Re-read
  // them after xterm has laid out the new screen size.
  void _terminalChanged() {
    if (_selectionUpdatePending || !_hasSelection) return;
    _selectionUpdatePending = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _selectionUpdatePending = false;
      if (!mounted) return;
      if (_selection.selection == null) {
        _selection.clearSelection();
      } else {
        setState(() {});
      }
    });
  }

  @override
  void didUpdateWidget(TerminalSurface oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.terminal != _terminal) {
      oldWidget.terminal.removeListener(_terminalChanged);
      _terminal.addListener(_terminalChanged);
      _selection.clearSelection();
    }
    if (!widget.canInput) {
      _ctrl = _alt = _ime = false;
      _focus.canRequestFocus = true;
    }
  }

  @override
  void dispose() {
    _edgeScroll?.cancel();
    _terminal.removeListener(_terminalChanged);
    _selection.clearSelection();
    _selection.dispose();
    _scroll.dispose();
    _focus.dispose();
    _imeFocus.dispose();
    super.dispose();
  }

  void _keyboard(bool show) {
    if (!_mobile) {
      if (show) {
        _view.currentState?.requestKeyboard();
      } else {
        _focus.unfocus();
      }
      return;
    }
    if (show && _imeFocus.hasFocus) {
      // Android's Back button can hide the keyboard without removing focus.
      SystemChannels.textInput.invokeMethod<void>('TextInput.show');
      return;
    }
    setState(() => _ime = show);
    _focus.canRequestFocus = !show;
    if (!show) _focus.requestFocus();
    if (show && _imeFocus.context != null) _imeFocus.requestFocus();
  }

  // xterm requests focus on tap-down, before it can distinguish a long press
  // or a scroll. Only bring up the IME after a completed tap on the screen.
  void _pointerUp(PointerUpEvent event) {
    final down = _tap;
    _tap = null;
    if (event.kind != PointerDeviceKind.touch) return;
    final range = _selection.selection?.normalized;
    if (range != null) {
      if (range != _beforeTap) _extendWrappedWord(range);
      return;
    }
    if (_mobile &&
        widget.canInput &&
        down?.pointer == event.pointer &&
        event.timeStamp - down!.timeStamp < kLongPressTimeout &&
        (event.position - down.position).distance < kTouchSlop) {
      _keyboard(true);
    }
  }

  // xterm finds the word within one physical row. A path or URL often
  // wraps across several rows on a phone.
  void _extendWrappedWord(BufferRange range) {
    final buffer = _terminal.buffer;
    final lines = buffer.lines;
    var first = range.begin, last = range.end;
    while (first.x == 0 && first.y > 0 && lines[first.y].isWrapped) {
      final prev = buffer.getWordBoundary(
        CellOffset(_terminal.viewWidth, first.y - 1),
      );
      if (prev == null) break;
      first = prev.begin;
    }
    while (last.x == _terminal.viewWidth &&
        last.y + 1 < lines.length &&
        lines[last.y + 1].isWrapped) {
      final next = buffer.getWordBoundary(CellOffset(0, last.y + 1));
      if (next == null) break;
      last = next.end;
    }
    final line = lines[last.y];
    final length = line.getTrimmedLength(line.length);
    if (last.x > length) last = CellOffset(length, last.y);
    if (last.isAfter(first) && (first != range.begin || last != range.end)) {
      _select(first, last);
    }
  }

  void _afterInput() {
    if (_ctrl || _alt) setState(() => _ctrl = _alt = false);
    if (_selection.selection != null) _selection.clearSelection();
    if (_scroll.hasClients && _scroll.position.extentAfter > 0) {
      _scroll.jumpTo(_scroll.position.maxScrollExtent);
    }
  }

  void _type(String text) {
    if (!widget.canInput) return;
    if (_alt) _terminal.textInput('\x1b');
    final control =
        _ctrl &&
        text.length == 1 &&
        _terminal.charInput(text.toLowerCase().codeUnitAt(0), ctrl: true);
    if (!control) _terminal.textInput(text);
    _afterInput();
  }

  void _key(TerminalKey key) {
    if (!widget.canInput) return;
    _terminal.keyInput(key, ctrl: _ctrl, alt: _alt);
    _afterInput();
  }

  KeyEventResult _modifiedKey(FocusNode node, KeyEvent event) {
    if ((_ctrl || _alt) &&
        event is! KeyUpEvent &&
        event.character?.isNotEmpty == true) {
      _type(event.character!);
      return KeyEventResult.handled;
    }
    return KeyEventResult.ignored;
  }

  KeyEventResult _imeKey(FocusNode node, KeyEvent event) {
    // Printable characters go through the IME. Route navigation keys and
    // hardware shortcuts to the same xterm handler used with the IME closed.
    final keyboard = HardwareKeyboard.instance;
    if (!keyboard.isControlPressed &&
        !keyboard.isAltPressed &&
        !keyboard.isMetaPressed &&
        event.logicalKey.keyLabel.length == 1) {
      return KeyEventResult.ignored;
    }
    return _focus.onKeyEvent?.call(_focus, event) ?? KeyEventResult.ignored;
  }

  Future<void> _paste() async {
    final data = await Clipboard.getData(Clipboard.kTextPlain);
    if (!mounted || !widget.canInput || data?.text == null) return;
    _terminal.paste(data!.text!);
    _afterInput();
    if (!_ime) _focus.requestFocus();
  }

  Future<void> _copy() async {
    final range = _selection.selection;
    if (range == null) return;
    final text = _terminal.buffer.getText(range);
    if (text.isEmpty) return;
    try {
      await Clipboard.setData(ClipboardData(text: text));
      if (mounted && _selection.selection == range) _selection.clearSelection();
    } on PlatformException {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(const SnackBar(content: Text('無法寫入剪貼簿')));
    }
  }

  void _select(CellOffset first, CellOffset last) {
    final buffer = _terminal.buffer;
    _selection.setSelection(
      buffer.createAnchorFromOffset(first),
      buffer.createAnchorFromOffset(last),
    );
  }

  void _expandSelection({bool all = false}) {
    final range = _selection.selection?.normalized;
    if (range == null) return;
    final lines = _terminal.buffer.lines;
    int first = all ? 0 : range.begin.y;
    int last = all ? lines.length - 1 : range.end.y;
    while (first > 0 && lines[first].isWrapped) {
      first--;
    }
    while (last + 1 < lines.length && lines[last + 1].isWrapped) {
      last++;
    }
    while (last > first &&
        lines[last].getTrimmedLength(lines[last].length) == 0) {
      last--;
    }
    _select(
      CellOffset(0, first),
      CellOffset(lines[last].getTrimmedLength(lines[last].length), last),
    );
  }

  void _drag(bool start, PointerMoveEvent event) {
    final render = _view.currentState!.renderTerminal;
    _dragLocation = render.globalToLocal(event.position) + _dragOffset;
    _moveHandle(start, _dragLocation);
    if (_dragLocation.dy >= 0 && _dragLocation.dy < render.size.height) {
      _edgeScroll?.cancel();
      return;
    }
    if (_edgeScroll?.isActive == true) return;
    _edgeScroll = Timer.periodic(const Duration(milliseconds: 70), (timer) {
      final step = _dragLocation.dy < 0
          ? -render.lineHeight
          : render.lineHeight;
      final position = _scroll.position;
      final next = (position.pixels + step).clamp(
        position.minScrollExtent,
        position.maxScrollExtent,
      );
      if (position.pixels == next || _selection.selection == null) {
        timer.cancel();
        return;
      }
      _scroll.jumpTo(next);
      _moveHandle(start, _dragLocation);
    });
  }

  void _moveHandle(bool start, Offset location) {
    final range = _selection.selection?.normalized;
    if (range == null) return;
    final render = _view.currentState!.renderTerminal;
    final cell = render.getCellOffset(location);
    final line = _terminal.buffer.lines[cell.y];
    int x = cell.x;
    if (x > 0 && line.getWidth(x - 1) == 2) x--;
    if (!start) x += line.getWidth(x) == 2 ? 2 : 1;
    final next = CellOffset(x.clamp(0, line.length), cell.y);
    if (start && next.isBefore(range.end)) _select(next, range.end);
    if (!start && next.isAfter(range.begin)) _select(range.begin, next);
  }

  Widget _handle(CellOffset point, {required bool start}) {
    final render = _view.currentState!.renderTerminal;
    final offset = render.getOffset(point);
    final height = render.lineHeight;
    final color = Theme.of(context).colorScheme.primary;
    final y = offset.dy + (start ? 0 : height);
    final visible = y >= 0 && y <= render.size.height;
    final knobY = visible
        ? (y + (start ? -7 : 7)).clamp(
            9.0,
            (render.size.height - 9).clamp(9.0, double.infinity),
          )
        : y;
    final knobX = (offset.dx + (start ? -7 : 7)).clamp(
      9.0,
      (render.size.width - 9).clamp(9.0, double.infinity),
    );
    return Positioned(
      key: ValueKey(start ? 'selection-start' : 'selection-end'),
      left: knobX - 20,
      top: knobY - 20,
      width: 40,
      height: 40,
      child: Listener(
        behavior: HitTestBehavior.opaque,
        onPointerDown: (event) {
          final target =
              offset +
              Offset((start ? .5 : -.5) * render.cellSize.width, height / 2);
          _dragOffset = target - render.globalToLocal(event.position);
        },
        onPointerMove: (event) => _drag(start, event),
        onPointerCancel: (_) => _edgeScroll?.cancel(),
        onPointerUp: (_) => _edgeScroll?.cancel(),
        child: Center(
          child: Container(
            width: 17,
            height: 17,
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(9).copyWith(
                bottomRight: start ? Radius.zero : null,
                topLeft: start ? null : Radius.zero,
              ),
              color: color,
              border: Border.all(color: Colors.white),
            ),
          ),
        ),
      ),
    );
  }

  Widget _button(
    String label,
    VoidCallback action, {
    bool selected = false,
    bool repeat = false,
    bool needsInput = true,
  }) => Expanded(
    child: SessionKey(
      label,
      widget.canInput || !needsInput ? action : null,
      selected: selected,
      repeat: repeat,
    ),
  );

  Widget _special(String label, TerminalKey key) =>
      _button(label, () => _key(key), repeat: true);

  Widget _controls() {
    final selecting = _selection.selection != null;
    final open = _mobile ? _ime : _focus.hasFocus;
    return Material(
      color: Theme.of(context).colorScheme.surfaceContainerLow,
      child: SafeArea(
        top: false,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Expanded(
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: selecting
                    ? [
                        _button('複製', _copy, needsInput: false),
                        _button('整行', _expandSelection, needsInput: false),
                        _button(
                          '全選',
                          () => _expandSelection(all: true),
                          needsInput: false,
                        ),
                        _button(
                          '取消',
                          _selection.clearSelection,
                          needsInput: false,
                        ),
                      ]
                    : [
                        _special('Esc', TerminalKey.escape),
                        _special('Tab', TerminalKey.tab),
                        _special('Home', TerminalKey.home),
                        _special('End', TerminalKey.end),
                        _special('PgUp', TerminalKey.pageUp),
                        _special('↑', TerminalKey.arrowUp),
                        _special('PgDn', TerminalKey.pageDown),
                        _button('貼上', _paste),
                      ],
              ),
            ),
            Expanded(
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  _button(
                    'Ctrl',
                    () => setState(() => _ctrl = !_ctrl),
                    selected: _ctrl,
                  ),
                  _button(
                    'Alt',
                    () => setState(() => _alt = !_alt),
                    selected: _alt,
                  ),
                  _button('Ctrl+C', () {
                    _terminal.textInput('\x03');
                    _afterInput();
                  }),
                  if (selecting)
                    _button('貼上', _paste)
                  else
                    _button('/', () => _type('/')),
                  _special('←', TerminalKey.arrowLeft),
                  _special('↓', TerminalKey.arrowDown),
                  _special('→', TerminalKey.arrowRight),
                  Expanded(
                    child: IconButton(
                      tooltip: open ? '收起鍵盤' : '鍵盤',
                      icon: Icon(
                        open
                            ? Icons.keyboard_hide_rounded
                            : Icons.keyboard_outlined,
                      ),
                      onPressed: widget.canInput
                          ? () => _keyboard(!open)
                          : null,
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) => LayoutBuilder(builder: _layout);

  Widget _layout(BuildContext context, BoxConstraints constraints) {
    final preferred = 88 + MediaQuery.paddingOf(context).bottom;
    // Keep at least one line visible as the IME opens in landscape.
    final controlsHeight = (constraints.maxHeight - 40).clamp(0.0, preferred);
    return Column(
      children: [
        Expanded(
          child: ColoredBox(
            color: _theme.background,
            child: Padding(
              padding: const EdgeInsets.all(8),
              child: Stack(
                fit: StackFit.expand,
                children: [
                  Listener(
                    onPointerDown: (event) {
                      _beforeTap = _selection.selection?.normalized;
                      _tap = _beforeTap == null ? event : null;
                    },
                    onPointerMove: (event) {
                      if (_tap != null &&
                          (event.position - _tap!.position).distance >=
                              kTouchSlop) {
                        _tap = null;
                      }
                    },
                    onPointerUp: _pointerUp,
                    child: TerminalView(
                      _terminal,
                      theme: _theme,
                      key: _view,
                      controller: _selection,
                      focusNode: _focus,
                      scrollController: _scroll,
                      readOnly: !widget.canInput,
                      hardwareKeyboardOnly: _mobile,
                      alwaysShowCursor: _ime,
                      keyboardType: TextInputType.text,
                      onKeyEvent: _modifiedKey,
                      textStyle: const TerminalStyle(
                        fontSize: 13,
                        fontFamily: 'JetBrainsMono',
                      ),
                    ),
                  ),
                  ListenableBuilder(
                    listenable: Listenable.merge([_selection, _scroll]),
                    builder: (context, _) {
                      final range = _selection.selection?.normalized;
                      if (range == null || _view.currentState == null) {
                        return const SizedBox.shrink();
                      }
                      return Stack(
                        children: [
                          _handle(range.begin, start: true),
                          _handle(range.end, start: false),
                        ],
                      );
                    },
                  ),
                  if (_ime)
                    Positioned(
                      left: 0,
                      right: 0,
                      top: 0,
                      child: SessionTextInput(
                        onKeyEvent: _imeKey,
                        focusNode: _imeFocus,
                        compositionOnly: true,
                        onText: _type,
                        onEnter: () => _key(TerminalKey.enter),
                        onBackspace: () => _key(TerminalKey.backspace),
                        onDelete: () => _key(TerminalKey.delete),
                      ),
                    ),
                ],
              ),
            ),
          ),
        ),
        SizedBox(
          height: controlsHeight,
          child: ListenableBuilder(
            listenable: Listenable.merge([_selection, _focus]),
            builder: (_, _) => _controls(),
          ),
        ),
      ],
    );
  }
}
