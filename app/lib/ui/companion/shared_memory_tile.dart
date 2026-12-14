import 'package:flutter/material.dart';

import '../../data/companion.dart';
import 'shared_memory_page.dart';

/// Query local grant metadata only. Never read shared contents until opened.
class SharedMemoryTile extends StatefulWidget {
  const SharedMemoryTile({super.key, required this.api});
  final CompanionApi api;
  @override
  State<SharedMemoryTile> createState() => _SharedMemoryTileState();
}

class _SharedMemoryTileState extends State<SharedMemoryTile> {
  Future<Map<String, Object?>> _rpc(
    String method,
    Map<String, Object?> args,
  ) async =>
      (await widget.api.client.request('_codeaw/sharedMemory/$method', args)
              as Map)
          .cast<String, Object?>();
  late final _status = _rpc('status', {});
  @override
  Widget build(BuildContext context) => FutureBuilder(
    future: _status,
    builder: (context, snapshot) {
      final status = snapshot.data;
      if (status == null ||
          status['grantId'] is! String ||
          status['deviceId'] is! String ||
          status['server'] is! String ||
          status['expiresAt'] is! int ||
          (status['expiresAt'] as int) <=
              DateTime.now().millisecondsSinceEpoch) {
        return const SizedBox.shrink();
      }
      return ListTile(
        leading: const Icon(Icons.people_outline),
        title: const Text('共享記憶與偏好'),
        subtitle: const Text('只分享你指定的副本，與本機記憶分開'),
        trailing: const Icon(Icons.chevron_right),
        onTap: () => Navigator.of(context).push<void>(
          MaterialPageRoute(
            builder: (_) => SharedMemoryPage(
              call: _rpc,
              prepareQuestion: (selection) async {
                final target = await _rpc('prepareQuestion', selection);
                return (
                  destination: target['destination'] as String,
                  send: (String question, bool Function() live) async {
                    if (!live()) throw const FormatException();
                    final response = await _rpc('ask', {
                      'ticket': target['ticket'],
                      'question': question,
                    });
                    return response['answer'] as String;
                  },
                );
              },
              side: 'codeaw',
              server: status['server'] as String,
              deviceId: status['deviceId'] as String,
              grantId: status['grantId'] as String,
              summaries: () async => [
                for (final entry in (await widget.api.memories()).memories)
                  if (entry.json['scope'] == 'local_private' &&
                      entry.description.isNotEmpty)
                    entry.description,
              ],
            ),
          ),
        ),
      );
    },
  );
}
