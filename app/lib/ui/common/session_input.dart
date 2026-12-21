import 'dart:async';

import 'package:flutter/material.dart';

/// A local IME composing buffer for a session whose cursor lives on the host.
class SessionTextInput extends StatefulWidget {
  const SessionTextInput({
    super.key,
    required this.onText,
    required this.onEnter,
    required this.onBackspace,
    required this.onDelete,
    this.focusNode,
    this.onKeyEvent,
    this.compositionOnly = false,
  });

  final ValueChanged<String> onText;
  final VoidCallback onEnter;
  final VoidCallback onBackspace;
  final VoidCallback onDelete;
  final FocusNode? focusNode;
  final FocusOnKeyEventCallback? onKeyEvent;
  final bool compositionOnly;

  @override
  SessionTextInputState createState() => SessionTextInputState();
}

class SessionTextInputState extends State<SessionTextInput> {
  // A delete in an empty field produces no edit. Losing the left guard is
  // Backspace, losing the right one is Delete.
  static const _guard = '\u200b';
  static const _idle = TextEditingValue(
    text: '$_guard$_guard',
    selection: TextSelection.collapsed(offset: 1),
  );
  late final _controller = TextEditingController.fromValue(_idle)
    ..addListener(_commit);

  late final _focus = widget.focusNode ?? FocusNode();

  @override
  void initState() {
    super.initState();
    _focus.requestFocus();
  }

  void submit() {
    _controller.clearComposing();
    widget.onEnter();
  }

  void _commit() {
    final value = _controller.value;
    // Some IMEs commit just by clearing the composing range. Listen to the
    // editing value, including range-only updates, and never reset mid-word.
    if (value == _idle ||
        (value.composing.isValid && !value.composing.isCollapsed)) {
      return;
    }
    // Losing focus clears the composing range even for unfinished text.
    if (!_focus.hasFocus) {
      _controller.value = _idle;
      return;
    }
    var text = value.text;
    if (text.startsWith(_guard)) text = text.substring(1);
    if (text.endsWith(_guard)) text = text.substring(0, text.length - 1);
    _controller.value = _idle;
    if (text.isNotEmpty) {
      widget.onText(text);
    } else if (value.text.length < _idle.text.length) {
      if (value.text.isNotEmpty && value.selection.baseOffset == 1) {
        widget.onDelete();
      } else {
        widget.onBackspace();
      }
    }
  }

  @override
  void dispose() {
    if (widget.focusNode == null) _focus.dispose();
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final field = TextField(
      controller: _controller,
      focusNode: _focus,
      keyboardType: TextInputType.text,
      textInputAction: TextInputAction.done,
      // Flutter Android sets TYPE_TEXT_VARIATION_VISIBLE_PASSWORD when
      // suggestions are disabled, which locks many IMEs into Latin mode.
      enableSuggestions: true,
      autocorrect: false,
      enableIMEPersonalizedLearning: false,
      smartQuotesType: SmartQuotesType.disabled,
      smartDashesType: SmartDashesType.disabled,
      onTapOutside: (_) {},
      onEditingComplete: submit,
      decoration: InputDecoration(
        isDense: true,
        prefixIcon: widget.compositionOnly
            ? null
            : const Icon(Icons.keyboard_outlined, size: 20),
        prefixIconConstraints: const BoxConstraints(minWidth: 36),
        contentPadding: const EdgeInsets.symmetric(horizontal: 8, vertical: 8),
        border: InputBorder.none,
        filled: true,
        fillColor: Theme.of(context).colorScheme.surface,
      ),
    );
    if (!widget.compositionOnly) return field;
    return ValueListenableBuilder(
      valueListenable: _controller,
      child: Focus(
        canRequestFocus: false,
        onKeyEvent: (node, event) {
          if (_controller.value != _idle) return KeyEventResult.ignored;
          return widget.onKeyEvent?.call(node, event) ?? KeyEventResult.ignored;
        },
        child: field,
      ),
      builder: (_, value, child) =>
          Offstage(offstage: value == _idle, child: child),
    );
  }
}

/// A compact key that leaves focus on the terminal or IME while tapped.
class SessionKey extends StatefulWidget {
  const SessionKey(
    this.label,
    this.onPressed, {
    super.key,
    this.icon,
    this.selected = false,
    this.repeat = false,
  });

  final String label;
  final IconData? icon;
  final VoidCallback? onPressed;
  final bool selected;
  final bool repeat;

  @override
  State<SessionKey> createState() => _SessionKeyState();
}

class _SessionKeyState extends State<SessionKey> {
  Timer? _timer;

  void _repeat() {
    widget.onPressed?.call();
    _timer?.cancel();
    _timer = Timer.periodic(
      const Duration(milliseconds: 85),
      (_) => widget.onPressed?.call(),
    );
  }

  @override
  void didUpdateWidget(SessionKey oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.label != widget.label ||
        !widget.repeat ||
        widget.onPressed == null) {
      _timer?.cancel();
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.all(1.5),
      child: Listener(
        onPointerUp: (_) => _timer?.cancel(),
        onPointerCancel: (_) => _timer?.cancel(),
        child: TextButton(
          onPressed: widget.onPressed,
          onLongPress: widget.repeat && widget.onPressed != null
              ? _repeat
              : null,
          style: TextButton.styleFrom(
            minimumSize: Size.zero,
            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
            padding: const EdgeInsets.symmetric(horizontal: 3),
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(6),
            ),
            foregroundColor: widget.selected
                ? colors.onPrimary
                : colors.onSurface,
            backgroundColor: widget.selected
                ? colors.primary
                : colors.surfaceContainerHigh,
          ),
          child: FittedBox(
            fit: BoxFit.scaleDown,
            child: widget.icon == null
                ? Text(widget.label, maxLines: 1)
                : Icon(widget.icon, size: 20, semanticLabel: widget.label),
          ),
        ),
      ),
    );
  }
}
