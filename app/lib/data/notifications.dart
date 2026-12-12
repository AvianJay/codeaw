import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';

import 'bridge_client.dart';

/// Local notifications while the app is in the background but still connected
/// (when it is not connected at all, the bridge pushes through ntfy instead).
class LocalNotifier {
  LocalNotifier(this.onOpenSession);

  final void Function(String sessionId) onOpenSession;
  final _plugin = FlutterLocalNotificationsPlugin();
  final _lastState = <String, String>{};
  bool _ready = false;
  bool foreground = true;
  bool viewingInbox = false;
  StreamSubscription<Map<String, dynamic>>? _sub;
  BridgeClient? _client;

  /// Shows an agent's notice inside the app, while it is open on another screen.
  void Function(String sessionId, String title, String body)? onForegroundNotice;

  static const _channel = AndroidNotificationDetails(
    'codeaw_attention',
    '需要注意',
    channelDescription: 'Agent 需要批准或已完成工作',
    importance: Importance.high,
    priority: Priority.high,
  );

  Future<void> init() async {
    if (kIsWeb) return;
    try {
      await _plugin.initialize(
        settings: const InitializationSettings(
          android: AndroidInitializationSettings('@mipmap/ic_launcher'),
          iOS: DarwinInitializationSettings(requestAlertPermission: false, requestBadgePermission: false, requestSoundPermission: false),
        ),
        onDidReceiveNotificationResponse: (r) {
          final id = r.payload;
          if (id != null && id.isNotEmpty) onOpenSession(id);
        },
      );
      final launch = await _plugin.getNotificationAppLaunchDetails();
      final payload = launch?.notificationResponse?.payload;
      if ((launch?.didNotificationLaunchApp ?? false) && payload != null) onOpenSession(payload);
      _ready = true;
    } catch (_) {
      _ready = false;
    }
  }

  Future<void> requestPermission() async {
    if (kIsWeb) return;
    await _plugin.resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>()?.requestNotificationsPermission();
    await _plugin.resolvePlatformSpecificImplementation<IOSFlutterLocalNotificationsPlugin>()?.requestPermissions(alert: true, badge: true, sound: true);
  }

  void watch(BridgeClient client, String Function(String agentId) agentName, String? Function(String sessionId) title) {
    unwatch();
    _client = client;
    client.onNotice = (notice) => _onNotice(notice, agentName);
    _sub = client.activity.listen((a) {
      final id = a['sessionId'] as String?;
      final state = a['state'] as String?;
      if (id == null || state == null) return;
      final prev = _lastState[id];
      _lastState[id] = state;
      if (prev == state || a['silent'] == true || client.isViewing(id)) return;
      final agent = agentName('${a['agentId'] ?? id.split(':').first}');
      final name = (a['title'] as String?) ?? title(id) ?? '';
      final completed = state == 'idle' && (prev == 'running' || prev == 'requires_action');
      if (!completed && state != 'requires_action') return;
      final heading = state == 'requires_action' ? '$agent 需要你的批准' : switch (a['stopReason']) {
        'error' => '$agent 發生錯誤', 'cancelled' => '$agent 已停止', _ => '$agent 已完成',
      };
      if (foreground) {
        if (prev != null && !viewingInbox) onForegroundNotice?.call(id, heading, name);
      } else if (_ready) {
        unawaited(_show(id, heading, name));
      }
    });
  }

  /// An agent used the `notify` tool. Returns whether this device showed it.
  bool _onNotice(Map<String, dynamic> notice, String Function(String agentId) agentName) {
    final id = notice['sessionId'] as String?;
    final message = notice['message'] as String?;
    if (id == null || message == null || message.isEmpty) return false;
    final agent = notice['agentName'] as String? ?? agentName('${notice['agentId'] ?? id.split(':').first}');
    final title = notice['title'] as String? ?? '$agent 有訊息給你';
    if (foreground) {
      final show = onForegroundNotice;
      if (show == null) return false;
      show(id, title, message);
      return true;
    }
    if (!_ready) return false;
    // Its own slot: the turn ending later must not replace what the agent said.
    unawaited(_show(id, title, message, slot: 'notice'));
    return true;
  }

  void unwatch() {
    _client?.onNotice = null;
    _client = null;
    _sub?.cancel();
    _sub = null;
    _lastState.clear();
  }

  Future<void> _show(String sessionId, String title, String body, {String slot = ''}) => _plugin.show(
    id: '$sessionId$slot'.hashCode & 0x7fffffff,
    title: title,
    body: body,
    notificationDetails: const NotificationDetails(android: _channel, iOS: DarwinNotificationDetails()),
    payload: sessionId,
  );

  void dispose() => unwatch();
}
