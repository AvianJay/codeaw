import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;

import 'host.dart';
import 'secure_transport.dart';

enum InboxKind { request, conversation, task, terminal }

enum InboxStatus { loading, online, offline, denied, unsupported, mismatch }

class InboxRow {
  const InboxRow(
    this.kind,
    this.id,
    this.title,
    this.status, {
    this.at,
    this.extra,
  });

  final InboxKind kind;
  final String id, title, status;
  final int? at;
  final String? extra;

  String route(String? companionHome) => switch (kind) {
    InboxKind.terminal => Uri(
      path: '/terminal',
      queryParameters: {'id': id},
    ).toString(),
    InboxKind.task => Uri(
      path: '/companion/manage',
      queryParameters: {'tab': 'tasks', 'task': id},
    ).toString(),
    _ =>
      id == companionHome
          ? '/companion'
          : Uri(path: '/session', queryParameters: {'id': id}).toString(),
  };
}

class InboxNode {
  const InboxNode(
    this.host,
    this.status, {
    this.rows = const [],
    this.partial = false,
  });

  final HostConfig host;
  final InboxStatus status;
  final List<InboxRow> rows;
  final bool partial;

  factory InboxNode.fromJson(HostConfig host, Map<String, dynamic> response) {
    if (host.bridgeId == null || response['bridgeId'] != host.bridgeId) {
      return InboxNode(host, InboxStatus.mismatch);
    }
    Iterable<Map<String, dynamic>> items(String key) =>
        (response[key] as List).cast<Map<String, dynamic>>();
    final chats = {
      for (final c in items('conversations')) c['sessionId'] as String: c,
    };
    final rows = <InboxRow>[
      for (final request in items('pending'))
        InboxRow(
          InboxKind.request,
          request['sessionId'],
          chats[request['sessionId']]?['title'] ?? request['sessionId'],
          request['kind'],
          at: request['expiresAt'],
        ),
      for (final chat in chats.values)
        InboxRow(
          InboxKind.conversation,
          chat['sessionId'],
          chat['title'],
          chat['state'],
          at: chat['updatedAt'],
          extra: chat['agentId'],
        ),
      for (final task in items('tasks'))
        InboxRow(
          InboxKind.task,
          task['id'],
          task['title'],
          task['state'],
          at: task['updatedAt'],
          extra: task['last'],
        ),
      for (final t in items('terminals'))
        InboxRow(
          InboxKind.terminal,
          t['terminalId'],
          '${t['project']} · ${t['shell']}',
          'running',
          extra: [t['terminalId'], ?t['backend']].join(' · '),
        ),
    ];
    return InboxNode(
      host,
      InboxStatus.online,
      rows: rows,
      partial: (response['unavailable'] as List?)?.isNotEmpty ?? false,
    );
  }
}

/// Short-lived fan-out only while the user is viewing All Bridges. Each
/// snapshot is authenticated as this device on its own origin. A partition,
/// denied grant or unavailable ledger must not hide other nodes.
class AllBridgesInbox extends ChangeNotifier {
  AllBridgesInbox({http.Client? client}) : _http = client ?? http.Client();
  final http.Client _http;
  List<InboxNode> nodes = const [];
  int _epoch = 0;
  bool loading = false;
  bool _disposed = false;

  Future<InboxNode> _fetch(HostConfig host) async {
    final urls = host.urls
        .where(bridgeTransportCandidate)
        .where(
          (url) =>
              !kIsWeb || HostConfig.httpBase(url).origin == Uri.base.origin,
        );
    if (host.bridgeId == null || urls.isEmpty) {
      return InboxNode(host, InboxStatus.unsupported);
    }
    for (final url in urls.take(4)) {
      if (_disposed) break;
      try {
        final request = http.Request(
          'GET',
          host.httpUri(url, '/api/subbridges/inbox'),
        )..followRedirects = false;
        final response = await bridgeRequest(
          host,
          url,
          request,
          _http,
        ).timeout(const Duration(seconds: 6));
        if (response.statusCode == 401 || response.statusCode == 403) {
          return InboxNode(host, InboxStatus.denied);
        }
        if (response.statusCode == 404 || response.statusCode == 405) {
          return InboxNode(host, InboxStatus.unsupported);
        }
        if (response.statusCode != 200) continue;
        return InboxNode.fromJson(
          host,
          jsonDecode(utf8.decode(response.bodyBytes)),
        );
      } catch (_) {
        // Retry only this host's validated alternate origins. Never display
        // transport exceptions which may include credentials or response data.
      }
    }
    return InboxNode(host, InboxStatus.offline);
  }

  Future<void> refresh(List<HostConfig> hosts) async {
    if (_disposed) return;
    final epoch = ++_epoch;
    loading = true;
    final prior = {for (final node in nodes) node.host: node};
    nodes = [
      for (final host in hosts)
        prior[host] ?? InboxNode(host, InboxStatus.loading),
    ];
    notifyListeners();
    var index = 0;
    Future<void> worker() async {
      while (epoch == _epoch && index < hosts.length) {
        final i = index++;
        final result = await _fetch(hosts[i]);
        if (epoch != _epoch) return;
        nodes[i] = result;
        notifyListeners();
      }
    }

    await Future.wait(List.generate(4, (_) => worker()));
    if (epoch == _epoch) {
      loading = false;
      notifyListeners();
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _epoch++;
    _http.close();
    super.dispose();
  }
}
