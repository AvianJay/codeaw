import 'package:flutter/material.dart';

import '../common/session_input.dart';

class DesktopKeyboard extends StatefulWidget {
  const DesktopKeyboard({
    super.key,
    required this.full,
    required this.enabled,
    required this.system,
    required this.onSwitch,
    required this.onText,
    required this.onKeys,
    required this.onPaste,
    required this.onSecureAttention,
  });

  final bool full, enabled, system;
  final VoidCallback onSwitch, onPaste, onSecureAttention;
  final ValueChanged<String> onText;
  final ValueChanged<List<int>> onKeys;

  @override
  State<DesktopKeyboard> createState() => _DesktopKeyboardState();
}

class _DesktopKeyboardState extends State<DesktopKeyboard> {
  final _ime = GlobalKey<SessionTextInputState>();

  // Modifiers are armed locally for one chord. No key stays down on the PC
  // while the user changes panels, rotates the phone or leaves the session.
  final _modifiers = <int>{};
  bool _functions = false;
  bool get _shift => _modifiers.contains(16);

  @override
  void didUpdateWidget(DesktopKeyboard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!widget.enabled || oldWidget.full != widget.full) {
      _modifiers.clear();
      _functions = false;
    }
  }

  void _press(List<int> codes) {
    if (!widget.enabled) return;
    final chord = {..._modifiers, ...codes}.toList();
    if (_modifiers.isNotEmpty) setState(_modifiers.clear);
    if (chord.length == 2 && chord.first == 17 && chord.last == 86) {
      widget.onPaste();
    } else if (widget.system &&
        chord.length == 3 &&
        chord.last == 46 &&
        chord.contains(17) &&
        chord.contains(18)) {
      widget.onSecureAttention();
    } else {
      widget.onKeys(chord);
    }
  }

  Widget _button(
    String label,
    VoidCallback action, {
    int flex = 2,
    IconData? icon,
    bool selected = false,
    bool repeat = false,
  }) => Expanded(
    flex: flex,
    child: SessionKey(
      label,
      widget.enabled ? action : null,
      icon: icon,
      selected: selected,
      repeat: repeat,
    ),
  );

  Widget _key(String label, int code, {int flex = 2}) => _button(
    label,
    () => _press([code]),
    flex: flex,
    repeat: code == 46 || (code >= 33 && code <= 40),
  );

  Widget _modifier(String label, int code) => _button(
    label,
    () => setState(() {
      if (!_modifiers.add(code)) _modifiers.remove(code);
    }),
    selected: _modifiers.contains(code),
    flex: 3,
  );

  List<Widget> _letters(String letters) => [
    for (final letter in letters.split(''))
      _key(_shift ? letter : letter.toLowerCase(), letter.codeUnitAt(0)),
  ];

  List<Widget> _arrows() => [
    _key('←', 37),
    _key('↑', 38),
    _key('↓', 40),
    _key('→', 39),
  ];

  List<Widget> _common() => [
    _key('Esc', 27),
    _key('Tab', 9),
    _button('Ctrl+C', () => _press([17, 67]), flex: 3),
    _button('Ctrl+V', () => _press([17, 86]), flex: 3),
    _button(
      '退格',
      () => _press([8]),
      repeat: true,
      icon: Icons.backspace_outlined,
    ),
    _key('Del', 46),
  ];

  Widget _switch() => Expanded(
    flex: 4,
    child: SessionKey(widget.full ? '輸入法' : '完整鍵盤', widget.onSwitch),
  );

  List<List<Widget>> _imeRows() => [
    _common(),
    [
      _button('Alt+Tab', () => _press([18, 9]), flex: 3),
      _key('Win', 91),
      ..._arrows(),
      _button('Enter', () => _ime.currentState?.submit(), flex: 3),
    ],
    [
      Expanded(
        flex: 12,
        child: !widget.enabled
            ? const SizedBox.shrink()
            : SessionTextInput(
                key: _ime,
                onText: widget.onText,
                onEnter: () => _press([13]),
                onBackspace: () => _press([8]),
                onDelete: () => _press([46]),
              ),
      ),
      _switch(),
    ],
  ];

  List<List<Widget>> _pcRows() => [
    [
      _switch(),
      _button(
        _functions ? 'ABC' : 'Fn / 符號',
        () => setState(() => _functions = !_functions),
        flex: 4,
        selected: _functions,
      ),
      ..._common(),
    ],
    if (_functions) ...[
      for (final start in [1, 7])
        [for (int i = start; i < start + 6; i++) _key('F$i', 111 + i)],
      [
        _key('Home', 36),
        _key('End', 35),
        _key('PgUp', 33),
        _key('PgDn', 34),
        _key('Ins', 45),
        _key('Caps', 20),
        _key('PrtSc', 44),
        if (widget.system)
          _button('Ctrl+Alt+Del', () {
            setState(_modifiers.clear);
            widget.onSecureAttention();
          }, flex: 4),
      ],
      [
        for (final (normal, shifted, code) in const [
          ('`', '~', 192),
          ('-', '_', 189),
          ('=', '+', 187),
          ('[', '{', 219),
          (']', '}', 221),
          ('\\', '|', 220),
          (';', ':', 186),
          ("'", '"', 222),
          (',', '<', 188),
          ('.', '>', 190),
          ('/', '?', 191),
        ])
          _key(_shift ? shifted : normal, code),
      ],
    ] else ...[
      [
        for (int i = 0; i < 10; i++)
          _key((_shift ? r'!@#$%^&*()' : '1234567890')[i], 48 + (i + 1) % 10),
      ],
      _letters('QWERTYUIOP'),
      _letters('ASDFGHJKL'),
      [
        _modifier('Shift', 16),
        ..._letters('ZXCVBNM'),
        _key('Enter', 13, flex: 3),
      ],
    ],
    [
      _modifier('Ctrl', 17),
      _modifier('Alt', 18),
      _modifier('Win', 91),
      if (_functions) _modifier('Shift', 16),
      _key('空白', 32, flex: _functions ? 3 : 5),
      if (_functions) _key('Enter', 13, flex: 3),
      ..._arrows(),
    ],
  ];

  @override
  Widget build(BuildContext context) {
    final rows = widget.full ? _pcRows() : _imeRows();
    return Material(
      color: Theme.of(context).colorScheme.surfaceContainerLow,
      child: LayoutBuilder(
        builder: (context, constraints) {
          final height = (constraints.maxHeight / rows.length).clamp(
            32.0,
            44.0,
          );
          return SingleChildScrollView(
            reverse: true,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                for (final keys in rows)
                  SizedBox(
                    height: height,
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: keys,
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
