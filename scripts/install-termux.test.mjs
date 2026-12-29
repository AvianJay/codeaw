// Host-side installer tests, not emulation of an Android runtime. Only the
// generated shell's platform rejection test runs the Android preflight here.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { install } from './install-termux.mjs';

const kit = fileURLToPath(new URL('../bridge/dist/termux/', import.meta.url));
const asset = 'codeaw-bridge-termux-arm64.tar.gz';
const linux = process.platform === 'linux';
const packaged = linux && fs.existsSync(path.join(kit, asset));

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeaw-install-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prefix = path.join(dir, 'prefix');
  const home = path.join(dir, "user's home");
  const bin = path.join(prefix, 'bin');
  const command = path.join(bin, 'codeaw-bridge');
  const from = path.join(dir, 'downloads');
  const root = path.join(home, '.local/share/codeaw-bridge-termux');
  const archive = path.join(from, asset);
  const checksums = path.join(from, 'SHA256SUMS');
  for (const dest of [bin, home, from]) fs.mkdirSync(dest, { recursive: true });
  fs.symlinkSync('/bin/sh', path.join(bin, 'sh'));
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const run = values => install(values ?? { 'from-dir': from }, prefix, home, 'example/codeaw');
  const launch = () => execFileSync(command, ['--help'], { encoding: 'utf8', env: { HOME: home, PATH: process.env.PATH } }).trim();
  function release(version = '1.0.0', extra = [], verifier = '') {
    const payload = path.join(dir, 'fixture');
    fs.mkdirSync(path.join(payload, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(payload, 'scripts'), { recursive: true });
    const files = {
      'dist/index.js': `console.log(${JSON.stringify(version)});`,
      'scripts/verify-termux.mjs': verifier,
      'termux.json': JSON.stringify({ target: 'termux-arm64', version, build: 1 }),
      'package.json': '{}', LICENSE: 'fixture',
    };
    for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(payload, name), data);
    execFileSync('tar', ['-czf', archive, ...Object.keys(files), ...extra], { cwd: payload });
    const sum = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
    fs.writeFileSync(checksums, `${sum}  ${asset}\n`);
  }
  return { dir, bin, home, command, from, root, archive, checksums, run, launch, release };
}

test('offline install, idempotent re-install, update and rollback preserve state and the previous generation', { skip: !linux }, t => {
  const qa = setup(t);
  const data = path.join(qa.home, '.codeaw', 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'sentinel'), 'retained');
  qa.release();
  qa.run();
  assert.equal(qa.launch(), '1.0.0');
  assert.throws(() => qa.run({ rollback: true }), /No previous/);
  qa.release('2.0.0');
  qa.run();
  const current = fs.statSync(qa.command);
  qa.run();
  assert.equal(fs.statSync(qa.command).ino, current.ino);
  assert.equal(current.mode & 0o777, 0o700);
  assert.equal(qa.launch(), '2.0.0');
  qa.run({ rollback: true });
  assert.equal(qa.launch(), '1.0.0');
  qa.run({ rollback: true });
  assert.equal(qa.launch(), '2.0.0');
  assert.equal(fs.readFileSync(path.join(data, 'sentinel'), 'utf8'), 'retained');
  assert.deepEqual(fs.readdirSync(qa.root), ['versions']);
});

test('bad downloads, invalid archives and failed self-checks cannot replace the active command', { skip: !linux }, t => {
  const qa = setup(t);
  qa.release();
  qa.run();
  fs.appendFileSync(qa.archive, 'corrupt');
  assert.throws(() => qa.run(), /SHA-256/);
  qa.release('2.0.0');
  fs.appendFileSync(qa.checksums, fs.readFileSync(qa.checksums));
  assert.throws(() => qa.run(), /duplicate checksum/);
  fs.writeFileSync(qa.checksums, '');
  assert.throws(() => qa.run(), /Missing/);
  qa.release('2.0.0', ['dist/index.js']);
  assert.throws(() => qa.run(), /Unsafe archive/);
  fs.symlinkSync(qa.home, path.join(qa.dir, 'fixture/dist/link'));
  qa.release('2.0.0', ['dist/link']);
  assert.throws(() => qa.run(), /regular files/);
  qa.release('2.0.0', ['--transform=s|^dist/|../|']);
  assert.throws(() => qa.run(), /Unsafe archive/);
  qa.release('2.0.0', [], 'process.exit(1)');
  assert.throws(() => qa.run(), /self-check/);
  assert.equal(qa.launch(), '1.0.0');
  assert.deepEqual(fs.readdirSync(qa.root), ['versions']);
});

test('interruption before launcher rename leaves the old command usable; retry and rollback verify cached files', { skip: !linux }, t => {
  const qa = setup(t);
  qa.release();
  qa.run();
  const versions = path.join(qa.root, 'versions');
  const first = path.join(versions, fs.readdirSync(versions)[0]);
  qa.release('2.0.0');
  const rename = fs.renameSync;
  const interrupt = t.mock.method(fs, 'renameSync', (src, dest) => {
    if (dest === qa.command) throw new Error('simulated interruption');
    rename(src, dest);
  });
  assert.throws(() => qa.run(), /simulated interruption/);
  interrupt.mock.restore();
  assert.equal(qa.launch(), '1.0.0');
  assert.ok(!fs.readdirSync(qa.bin).some(name => name.startsWith('.codeaw-launcher-')));
  qa.run();
  fs.writeFileSync(path.join(first, 'scripts/verify-termux.mjs'), 'process.exit(1)');
  assert.throws(() => qa.run({ rollback: true }), /Installed files changed/);
  assert.equal(qa.launch(), '2.0.0');
});

test('rejects unmanaged launchers, symlinked destinations and unsafe flags', { skip: !linux }, t => {
  const qa = setup(t);
  qa.release();
  fs.writeFileSync(qa.command, 'user script');
  assert.throws(() => qa.run(), /unmanaged command/);
  assert.equal(fs.readFileSync(qa.command, 'utf8'), 'user script');
  fs.unlinkSync(qa.command);
  fs.symlinkSync('missing', qa.command);
  assert.throws(() => qa.run(), /unmanaged command/);
  assert.throws(() => qa.run({ version: '../v1' }), /release tag/);
  assert.throws(() => qa.run({ rollback: true, 'from-dir': qa.from }), /one installation source/);
  assert.throws(() => qa.run({ 'bin-dir': qa.dir }), /private Termux/);
  fs.symlinkSync(qa.dir, path.join(qa.home, '.local'));
  assert.throws(() => qa.run({ 'bin-dir': path.join(qa.home, '.local/bin') }), /private directory/);
});

test('a command created during the first self-check wins the no-clobber rename', { skip: !linux }, t => {
  const qa = setup(t);
  qa.release('1.0.0', [], `import fs from 'node:fs';
    fs.writeFileSync(${JSON.stringify(qa.command)}, 'installed concurrently', { flag: 'wx' });`);
  assert.throws(() => qa.run(), /Launcher appeared|Command failed: mv/);
  assert.equal(fs.readFileSync(qa.command, 'utf8'), 'installed concurrently');
  assert.ok(!fs.readdirSync(qa.bin).some(name => name.startsWith('.codeaw-launcher-')));
});

test('fetches the exact release over HTTPS for nightly, stable and explicit tags', { skip: !linux }, t => {
  const qa = setup(t);
  qa.release();
  const before = process.env.PATH;
  process.env.PATH = `${qa.bin}:${before}`;
  t.after(() => { process.env.PATH = before; });
  fs.writeFileSync(path.join(qa.bin, 'curl'), `#!/bin/sh
set -eu
while [ "$1" != --output ]; do shift; done
printf '%s\\n' "$3" >> "${qa.dir}/requests"
cp "${qa.from}/\${3##*/}" "$2"
`, { mode: 0o700 });
  qa.run({});
  qa.run({ version: 'latest' });
  qa.run({ version: 'v1.0.0' });
  const urls = fs.readFileSync(path.join(qa.dir, 'requests'), 'utf8').trim().split('\n');
  assert.deepEqual(urls, ['download/nightly', 'latest/download', 'download/v1.0.0'].flatMap(route =>
    ['SHA256SUMS', asset].map(file => `https://github.com/example/codeaw/releases/${route}/${file}`)));
});

test('generated installer parses when piped, rejects Linux and installs the actual CI payload via the isolated test prefix', { skip: !packaged }, t => {
  const qa = setup(t);
  const input = fs.readFileSync(path.join(kit, 'install-termux.sh'));
  const help = execFileSync('sh', ['-s', '--', '--help'], { input, encoding: 'utf8' });
  assert.match(help, /--rollback/);
  const rejected = spawnSync('sh', ['-s', '--', '--from-dir', kit], { input, encoding: 'utf8' });
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /native ARM64 Termux/);
  qa.run({ 'from-dir': kit });
  assert.match(qa.launch(), /codeaw-bridge/);
});
