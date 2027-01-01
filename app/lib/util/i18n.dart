import 'package:flutter/widgets.dart';

/// Traditional Chinese for Chinese devices, English for all others. Both texts stand where they
/// are used, so neither can be forgotten.
String tr(String zh, String en) => WidgetsBinding.instance.platformDispatcher.locale.languageCode == 'zh' ? zh : en;
