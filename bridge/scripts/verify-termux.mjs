// Runs from the unpacked payload, both on the build host and before activation.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Client } from 'ssh2';
import { startBridge } from '../dist/bridge.js';
import { sshScript } from '../dist/subbridge/ssh-assets.js';
import { termuxPty } from '../dist/terminal/termux.js';
import { BUILD_TARGET, BUILD_NUMBER, VERSION, UPDATE_CHANNEL } from '../dist/version.js';

const read = name => fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const manifest = JSON.parse(read('termux.json'));
assert.equal(manifest.target, 'termux-arm64');
assert.equal(BUILD_TARGET || manifest.target, manifest.target);
assert.equal(manifest.version, VERSION);
assert.equal(manifest.build, BUILD_NUMBER);
assert.equal(manifest.channel, UPDATE_CHANNEL);
assert.equal(JSON.parse(read('package.json')).name, 'codeaw-bridge');
assert.ok(read('LICENSE').length > 0);
assert.equal(typeof startBridge, 'function');
assert.ok(sshScript.includes('codeaw-bridge') && !sshScript.includes('# INSERT_INSTALLER'));
assert.ok(new Client() instanceof Client);
const pty = new URL('../dist/terminal/codeaw-pty', import.meta.url);
assert.ok(fs.lstatSync(pty).isFile());
if (process.platform !== 'win32') fs.accessSync(pty, fs.constants.X_OK);
if (process.platform === 'android') assert.ok(termuxPty(), 'Termux PTY probe failed');
const db = new DatabaseSync(':memory:');
try { assert.equal(db.prepare('SELECT 1 AS ok').get().ok, 1); }
finally { db.close(); }
