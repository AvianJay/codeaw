// Private stdin/stdout protocol with subbridge_e2e_test.dart. Never launch the
// user's configured agents, bind a public address or print a device token.
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import { startTestBridge } from '../../../bridge/test/helpers.ts';

if (process.stdout.isTTY) throw new Error('This fixture needs a test harness');
const main = await startTestBridge();
const remote = await startTestBridge();
let stopped = false;
try {
  const a = main.bridge.subbridges, b = remote.bridge.subbridges;
  a.link(b.descriptor(remote.url), ['devices']);
  b.link(a.descriptor(main.url), ['devices']);
  await Promise.all([a.refresh(), b.refresh()]);
  for await (const command of createInterface({ input: process.stdin })) {
    if (command === 'pair') {
      const bootstrap = randomBytes(32).toString('hex');
      process.stdout.write(JSON.stringify({
        url: main.url, code: main.bridge.devices.createPairingCode(Date.now(), bootstrap), bootstrap,
        id: b.bridgeId, home: remote.home,
      }) + '\n');
    }
    if (command === 'stop-main') {
      await main.stop();
      stopped = true;
      process.stdout.write('stopped\n');
    }
  }
} finally {
  if (!stopped) await main.stop();
  await remote.stop();
}
