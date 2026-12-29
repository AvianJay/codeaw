import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { create, extract } from 'tar';
import { BUILD_NUMBER, UPDATE_CHANNEL, UPDATE_REPOSITORY, VERSION } from '../dist/version.js';

const bridge = fileURLToPath(new URL('../', import.meta.url));
const output = path.join(bridge, 'dist/termux');
const target = 'termux-arm64';
const asset = `codeaw-bridge-${target}.tar.gz`;
const installer = 'install-termux.sh';
const pty = 'dist/terminal/codeaw-pty';
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'codeaw-termux-build-'));
const stage = path.join(temp, 'payload');
const unpacked = path.join(temp, 'unpacked');
const copy = (name, source = name) => {
  const file = path.join(bridge, source);
  if (!fs.lstatSync(file).isFile()) throw new Error(`Not a regular file: ${source}`);
  fs.mkdirSync(path.dirname(path.join(stage, name)), { recursive: true });
  fs.copyFileSync(file, path.join(stage, name));
};

// An existing dist/ can also contain native bundles, development builds, logs
// and old compiled modules. Only take outputs corresponding to current sources.
function compiledModules(dir = '') {
  for (const entry of fs.readdirSync(path.join(bridge, 'src', dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) compiledModules(rel);
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      copy(path.join('dist', rel.replace(/\.ts$/, '.js')));
    }
  }
}

function buildPty() {
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT ||
    (process.platform === 'win32' && process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android/Sdk'));
  const ndk = process.env.ANDROID_NDK_HOME || process.env.ANDROID_NDK_ROOT ||
    (sdk && path.join(sdk, 'ndk/28.2.13676358'));
  const host = { linux: 'linux-x86_64', darwin: 'darwin-x86_64', win32: 'windows-x86_64' }[process.platform];
  const clang = ndk && host && path.join(ndk, 'toolchains/llvm/prebuilt', host, 'bin',
    process.platform === 'win32' ? 'clang.exe' : 'clang');
  if (!clang || !fs.existsSync(clang)) throw new Error('Set ANDROID_NDK_HOME to Android NDK 28.2.13676358');
  execFileSync(clang, ['--target=aarch64-linux-android24', '-std=c11', '-Wall', '-Wextra', '-Werror',
    '-O2', '-fstack-protector-strong', '-D_FORTIFY_SOURCE=2', '-fPIE', '-pie', '-Wl,-z,max-page-size=16384',
    '-Wl,-z,relro,-z,now', '-s', path.join(bridge, 'native/termux/pty.c'), '-o', path.join(stage, pty)],
    { stdio: 'inherit' });
}

function files(root, folder = '') {
  const result = [];
  for (const entry of fs.readdirSync(path.join(root, folder), { withFileTypes: true })) {
    const name = path.posix.join(folder, entry.name);
    if (entry.isDirectory()) result.push(...files(root, name));
    else {
      if (!entry.isFile() || /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.bin|cpu-features|node-pty-[^/]+)(?:\/|$)|\.(?:node|exe|dll|dylib|so(?:\.\d+)*)$/i.test(name)) {
        throw new Error(`Unexpected Termux payload entry: ${name}`);
      }
      const bytes = fs.readFileSync(path.join(root, name));
      if (name === pty) {
        // The only native payload is our freshly compiled Android ARM64 PIE.
        if (bytes.toString('hex', 0, 6) !== '7f454c460201' || bytes.readUInt16LE(16) !== 3 ||
            bytes.readUInt16LE(18) !== 183 || !bytes.includes('/system/bin/linker64\0')) {
          throw new Error('Invalid Android PTY executable');
        }
      } else if (['7f454c46', 'feedface', 'feedfacf', 'cefaedfe', 'cffaedfe'].includes(bytes.toString('hex', 0, 4)) ||
          bytes.toString('hex', 0, 2) === '4d5a') throw new Error(`Native executable in Termux archive: ${name}`);
      result.push(name);
    }
  }
  return result.sort();
}

try {
  if (!process.env.npm_execpath) throw new Error('Use npm run build:termux');
  copy('package.json');
  copy('package-lock.json');
  copy('LICENSE', '../LICENSE');
  copy('scripts/verify-termux.mjs');
  copy('scripts/termux-smoke.mjs');
  copy('test/fixtures/acp-lifecycle.mjs');
  compiledModules();
  buildPty();
  fs.writeFileSync(path.join(stage, 'termux.json'), JSON.stringify({
    target, version: VERSION, build: BUILD_NUMBER, channel: UPDATE_CHANNEL,
  }) + '\n');
  execFileSync(process.execPath, [process.env.npm_execpath, 'ci', '--omit=dev', '--omit=optional',
    '--ignore-scripts', '--no-bin-links', '--no-fund', '--no-audit'], { cwd: stage, stdio: 'inherit' });
  fs.rmSync(path.join(stage, 'node_modules/.package-lock.json'), { force: true });
  const entries = files(stage);
  const { packages } = JSON.parse(fs.readFileSync(path.join(stage, 'package-lock.json'), 'utf8'));
  for (const [name, pkg] of Object.entries(packages)) {
    if (name && (pkg.dev || pkg.optional) && fs.existsSync(path.join(stage, name))) {
      throw new Error(`Build-only or optional dependency in Termux release: ${name}`);
    }
  }
  const archive = path.join(temp, asset);
  await create({ cwd: stage, file: archive, gzip: true, portable: true, noMtime: true, strict: true,
    // Windows filesystems do not preserve the executable bit.
    onWriteEntry(entry) { if (entry.path === pty) entry.stat.mode = 0o100755; },
  }, entries);
  fs.mkdirSync(unpacked);
  await extract({ cwd: unpacked, file: archive, strict: true });
  if (files(unpacked).join('\n') !== entries.join('\n')) throw new Error('Archive file list mismatch');
  for (const args of [['scripts/verify-termux.mjs'], ['dist/index.js', '--help']]) {
    execFileSync(process.execPath, args, { cwd: unpacked, stdio: ['ignore', 'ignore', 'inherit'],
      env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '', CODEAW_HOME: path.join(temp, 'home') } });
  }

  // Produce a single curl | sh installer with no npm or checkout dependency.
  const source = fs.readFileSync(path.join(bridge, '../scripts/install-termux.mjs'), 'utf8').replaceAll('\r\n', '\n');
  fs.writeFileSync(path.join(temp, installer), `#!/bin/sh
set -eu
main() {
  command -v node >/dev/null || { echo 'Install Termux nodejs-lts and git first.' >&2; exit 1; }
  node --input-type=module - "$@" <<'CODEAW_TERMUX_INSTALLER'
${source}
main(process.argv.slice(2), ${JSON.stringify(UPDATE_REPOSITORY)});
CODEAW_TERMUX_INSTALLER
}
main "$@"
`);
  fs.mkdirSync(output, { recursive: true });
  const checksums = [asset, installer].map(name => {
    const file = path.join(temp, name);
    fs.copyFileSync(file, path.join(output, name));
    return `${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}  ${name}\n`;
  }).join('');
  fs.writeFileSync(path.join(output, 'SHA256SUMS'), checksums);
  console.log(`Verified ${entries.length} files in ${output}\n${checksums}`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
