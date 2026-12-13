import 'dart:convert';
import 'dart:io';

import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/companion.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/ui/companion/animation_draft.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;

// From app/ after npm ci in bridge/: flutter test test/manual_animation_smoke.dart
// Local smoke: a real Bridge, its standard ephemeral paired test device,
// and an in-process fake provider. Never consult the user's configuration.
const runner = r"""
import fs from "node:fs";
import YAML from "yaml";
import {startTestBridge} from "./test/helpers.ts";
import {portraitPng} from "./src/companion/portraits.ts";
let count = 0;
const tb = await startTestBridge({
  companion: {
    enabled:true, importClaudeMcp:false, baseUrl:'https://fixture.example.test/v1',
    apiKey:'fake-for-smoke', model:'test', briefing:{enabled:false}, checkins:{enabled:false},
  },
  fetchImpl: async (url, init) => {
    if (!String(url).endsWith('/images/generations')) throw new Error('Unexpected request');
    const p = JSON.parse(init.body);
    if (p.n !== 1 || p.model !== 'image-test' || ++count > 1) throw new Error('Unexpected paid retry');
    const rgba = Buffer.alloc(128 * 64 * 4, 255).toString('base64');
    return Response.json({data:[{b64_json: portraitPng({width:128,height:64,rgba}).toString('base64')}]});
  }
});
fs.writeFileSync(tb.loaded.file, YAML.stringify(tb.loaded.config));
console.log(JSON.stringify({url:tb.url, token:tb.tokenFor('flutter')}));
process.stdin.on('end', async () => {await tb.stop(); process.exit(count === 1 ? 0 : 1);});
process.stdin.resume();
""";

void main() {
  test(
    'Flutter CompanionApi → actual paired Bridge → mock provider → atlas save and retrieval',
    () async {
      final bridge = await Process.start('node', [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        runner,
      ], workingDirectory: Platform.environment['TEST_BRIDGE_DIR'] ?? '../bridge');
      final stderr = bridge.stderr.transform(utf8.decoder).join();
      addTearDown(() async {
        await bridge.stdin.close();
        expect(await bridge.exitCode.timeout(const Duration(seconds: 10)), 0, reason: await stderr);
      });
      final response = jsonDecode(await bridge.stdout.transform(utf8.decoder).transform(const LineSplitter()).first);
      final client = BridgeClient(
        HostConfig(
          name: 'Fixture',
          urls: [response['url']],
          token: response['token'],
          deviceId: 'flutter',
          deviceName: 'flutter',
        ),
      );
      addTearDown(client.dispose);
      final online = client.connected.first;
      client.start();
      await online.timeout(const Duration(seconds: 10));
      final api = CompanionApi(client);
      addTearDown(api.dispose);
      final info = (await api.refresh())!;
      expect(info.supportsAnimations, isTrue);
      expect(info.skills, isNotEmpty);
      final grid = await api.generateAnimation(
        id: 'flutter-1',
        model: 'image-test',
        prompt: 'color cycle',
        action: 'custom',
        saved: info,
      );
      final draft = await AnimationDraft.decode(base64Decode(grid), grid: true);
      final saved = await api.configure({
        'persona': {'petId': null},
        'animation': draft.withFrameMs(175).withPlayOnIdle(true).toJson(),
      });
      expect(saved.animationFrameMs, 175);
      expect(saved.animationPlayOnIdle, isTrue);
      expect(saved.petId, startsWith('codeaw-animation-'));
      final url = api.petUri(saved.petId!);
      final file = await http.get(url, headers: client.authHeaders);
      expect(file.statusCode, 200);
      final retrieved = await AnimationDraft.decode(file.bodyBytes);
      expect(retrieved.version, 3);
      expect((await api.refresh())!.petId, saved.petId);
      final clear = await api.configure({
        'persona': {'petId': null},
        'replaceAnimationId': saved.petId,
      });
      expect(clear.petId, isNull);
      expect((await http.get(url, headers: client.authHeaders)).statusCode, 404);
    },
    timeout: const Timeout(Duration(minutes: 2)),
  );
}
