// Embedded in install-termux.sh by bridge/scripts/build-termux.mjs. Only Node
// builtins are available before unpacking. Never install packages or start a
// server on the user's behalf.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const asset = 'codeaw-bridge-termux-arm64.tar.gz';
const marker = 'codeaw-termux-v1';
const stat = name => fs.lstatSync(name, { throwIfNoEntry: false });
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const fail = message => { throw new Error(message); };
const sha256 = data => createHash('sha256').update(data).digest('hex');
const usage = `Usage: sh install-termux.sh [options]
  --version nightly|latest|vX.Y.Z   Default: nightly
  --from-dir DIR                    Offline archive and SHA256SUMS
  --bin-dir DIR                     Private command directory (default: $PREFIX/bin)
  --rollback                        Switch to the previous verified installation
Requires native ARM64 Termux, Node.js with node:sqlite, Git, GNU tar, coreutils and curl (online).`;

function directory(base, dir) {
  const rel = path.relative(base, dir);
  if (rel === '..' || rel.startsWith('../')) fail('Use a directory inside private Termux $HOME');
  let current = base;
  for (const component of rel.split('/').filter(Boolean)) {
    current = path.join(current, component);
    if (!stat(current)) fs.mkdirSync(current, { mode: 0o700 });
    if (!stat(current).isDirectory()) fail(`Not a private directory: ${current}`);
  }
}

function download(base, from, name, dest, limit) {
  if (from) {
    const source = path.join(from, name);
    if (!stat(source)?.isFile() || fs.statSync(source).size > limit) fail(`Invalid local ${name}`);
    fs.copyFileSync(source, dest);
  } else {
    execFileSync('curl', ['-q', '--fail', '--location', '--silent', '--show-error', '--retry', '3',
      '--connect-timeout', '15', '--max-time', '300', '--max-filesize', String(limit),
      '--proto', '=https', '--proto-redir', '=https', '--output', dest, `${base}/${name}`],
      { stdio: ['ignore', 'ignore', 'inherit'] });
  }
  if (fs.statSync(dest).size > limit) fail(`Oversized ${name}`);
}

function unpack(archive, payload) {
  // The builder emits only regular files. Reject traversal, links, special
  // files and duplicate names before extracting anything, including offline.
  const options = { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: { ...process.env, TAR_OPTIONS: '', LC_ALL: 'C' } };
  const list = flag => execFileSync('tar', [flag, archive, '--quoting-style=escape'], options).replace(/\n$/, '').split('\n');
  const names = list('-tzf');
  if (names.length !== new Set(names).size || names.some(name =>
    !/^(?:(?:dist|node_modules|scripts|test)\/.+|LICENSE|termux\.json|package(?:-lock)?\.json)$/.test(name) ||
    name.includes('\\') || name.split('/').some(part => ['', '.', '..'].includes(part)))) fail('Unsafe archive path');
  const verbose = list('-tvzf');
  if (verbose.length !== names.length || verbose.some(row => row[0] !== '-')) fail('Only regular files are allowed');
  fs.mkdirSync(payload);
  execFileSync('tar', ['-xzf', archive, '--no-same-owner', '--no-same-permissions', '--keep-old-files', '-C', payload], options);
}

// The download hash checks the archive, not an old unpacked directory.
// Pin the actual files in the launcher, and recheck them before reuse/rollback.
function treeHash(root) {
  if (!stat(root)?.isDirectory()) fail('Missing version directory');
  const hash = createHash('sha256');
  function visit(dir) {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      const info = fs.lstatSync(file);
      if (info.isDirectory()) visit(file);
      else {
        if (!info.isFile() || info.nlink !== 1 || /^\.env(?:\.|$)/i.test(name)) fail('Unexpected file in Termux version');
        hash.update(path.relative(root, file)).update('\0').update(sha256(fs.readFileSync(file)));
      }
    }
  }
  visit(root);
  return hash.digest('hex');
}

function verify(dir, node) {
  for (const name of ['dist/index.js', 'scripts/verify-termux.mjs', 'termux.json', 'package.json', 'LICENSE']) {
    if (!stat(path.join(dir, name))?.isFile()) fail(`Missing ${name}`);
  }
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'termux.json'), 'utf8'));
  if (meta.target !== 'termux-arm64' || !/^\d+\.\d+\.\d+$/.test(meta.version) ||
      !Number.isSafeInteger(meta.build) || meta.build < 0) fail('Invalid Termux build metadata');
  const opts = { cwd: dir, timeout: 30000, stdio: 'ignore', env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' } };
  try {
    execFileSync(node, ['scripts/verify-termux.mjs'], opts);
    execFileSync(node, ['dist/index.js', '--help'], opts);
  } catch { fail('Bridge self-check failed; check Termux Node.js, SQLite and required libraries'); }
  return `${meta.version}+${meta.build}`;
}

export function install(values, prefix, home, repository) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) fail('Invalid release repository');
  const version = values.version ?? 'nightly';
  const from = values['from-dir'];
  if (!/^(nightly|latest|v\d+\.\d+\.\d+)$/.test(version)) fail('Invalid release tag');
  if ([values.version, from, values.rollback].filter(v => v !== undefined).length > 1) fail('Choose one installation source');
  if (from === '' || values['bin-dir'] === '') fail('Missing directory');
  const bin = path.resolve(values['bin-dir'] ?? path.join(prefix, 'bin'));
  const node = path.join(prefix, 'bin/node');
  const command = path.join(bin, 'codeaw-bridge');
  const root = path.join(home, '.local/share/codeaw-bridge-termux');
  const versions = path.join(root, 'versions');
  const entry = hash => path.join(versions, hash, 'dist/index.js');
  const launcher = (current, previous) =>
    `#!${prefix}/bin/sh\n# ${marker} ${current} ${previous}\nexec ${quote(node)} ${quote(entry(current))} "$@"\n`;
  if (bin !== path.join(prefix, 'bin')) directory(home, bin);
  const old = stat(command);
  let active, previous;
  if (old) {
    const conflict = `Refusing to replace an unmanaged command: ${command}. Use --bin-dir "$HOME/.local/bin" to install separately.`;
    if (!old.isFile() || old.size > 4096) fail(conflict);
    const text = fs.readFileSync(command, 'utf8');
    const match = text.match(/^# codeaw-termux-v1 ([a-f0-9]{64}) (-|[a-f0-9]{64})$/m);
    if (!match || text !== launcher(match[1], match[2])) fail(conflict);
    [, active, previous] = match;
  }
  if (values.rollback && (!previous || previous === '-')) fail('No previous Termux version to restore');
  directory(home, versions);
  const stage = fs.mkdtempSync(path.join(root, '.stage-'));
  const pending = path.join(bin, `.codeaw-launcher-${randomUUID()}`);
  try {
    let next = previous;
    let label;
    if (!values.rollback) {
      const base = `https://github.com/${repository}/releases/` +
        (version === 'latest' ? 'latest/download' : `download/${version}`);
      const sums = path.join(stage, 'SHA256SUMS');
      const archive = path.join(stage, asset);
      download(base, from, 'SHA256SUMS', sums, 1024 * 1024);
      const lines = fs.readFileSync(sums, 'utf8').split(/\r?\n/).filter(line => line.split(/\s+/)[1]?.replace(/^\*/, '') === asset);
      if (lines.length !== 1 || !/^[a-f\d]{64}\s+\*?\S+$/i.test(lines[0])) fail(`Missing, invalid or duplicate checksum for ${asset}`);
      download(base, from, asset, archive, 64 * 1024 * 1024);
      if (sha256(fs.readFileSync(archive)) !== lines[0].slice(0, 64).toLowerCase()) {
        fail('SHA-256 mismatch; retry if nightly is being published');
      }
      const payload = path.join(stage, 'payload');
      unpack(archive, payload);
      next = treeHash(payload);
      const target = path.join(versions, next);
      if (!stat(target)) {
        label = verify(payload, node);
        fs.renameSync(payload, target);
      }
    }
    if (!label) {
      const candidate = path.join(versions, next);
      if (treeHash(candidate) !== next) fail('Installed files changed; refusing to activate this version');
      label = verify(candidate, node);
    }
    if (active !== next) {
      // One atomic command file records *both* generations. A killed installer
      // cannot leave a mixed pair of pointers or a missing live command.
      fs.writeFileSync(pending, launcher(next, active ?? '-'), { flag: 'wx', mode: 0o700 });
      if (old) {
        if (stat(command)?.ino !== old.ino) fail('Launcher changed during installation; retry');
        fs.renameSync(pending, command);
      } else {
        // Android can deny hard links even within a private directory. Publish
        // with a no-clobber rename in the same directory instead. GNU mv -n
        // can report success when it skipped an existing destination.
        execFileSync('mv', ['-nT', '--', pending, command], { stdio: 'ignore' });
        if (stat(pending)) fail('Launcher appeared during installation; nothing was replaced');
      }
    }
    console.log(`Termux Bridge ${label} (${next.slice(0, 12)}) ready.\nStart: ${quote(command)} start`);
    console.log('After updating, stop and start the process. A config reload does not load new code.');
  } finally {
    fs.rmSync(pending, { force: true });
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

export function main(args, repository) {
  try {
    const { values } = parseArgs({ args, options: {
      version: { type: 'string' }, 'bin-dir': { type: 'string' }, 'from-dir': { type: 'string' },
      rollback: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) return console.log(usage);
    const prefix = process.env.TERMUX__PREFIX || process.env.PREFIX;
    if (process.platform !== 'android' || process.arch !== 'arm64' ||
        !/^\/data\/(?:data|user\/\d+)\/com\.termux\/files\/usr$/.test(prefix ?? '')) fail('Requires native ARM64 Termux (not Linux or PRoot)');
    process.umask(0o077);
    const home = fs.realpathSync.native(process.env.HOME);
    const privateHome = fs.realpathSync.native(path.resolve(prefix, '../home'));
    if (home !== privateHome && !home.startsWith(privateHome + '/')) fail('Use a private Termux HOME');
    if (!process.getBuiltinModule('node:sqlite')?.DatabaseSync) fail('Install Termux nodejs-lts with SQLite');
    for (const tool of ['git', 'tar', 'mv', ...(values['from-dir'] || values.rollback ? [] : ['curl'])]) {
      try { execFileSync(tool, ['--version'], { stdio: 'ignore' }); }
      catch { fail(`Install the Termux ${tool} package first`); }
    }
    install(values, prefix, home, repository);
  } catch (error) {
    console.error(`codeaw: ${error.message}`);
    process.exitCode = 1;
  }
}
