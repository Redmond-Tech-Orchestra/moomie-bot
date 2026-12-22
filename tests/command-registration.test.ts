import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { commandsHash, needsRegistration, saveRegistration } from '../src/command-registration.js';

const commands = [{ name: 'sales-report', description: 'Sales report', options: [{ name: 'concert', type: 3 }] }];

test('command hash changes only when what would be sent to Discord changes', () => {
  const base = commandsHash(commands, 'client', 'guild');
  assert.equal(commandsHash(structuredClone(commands), 'client', 'guild'), base);
  assert.notEqual(commandsHash([{ ...commands[0], options: [] }], 'client', 'guild'), base);
  assert.notEqual(commandsHash(commands, 'other-client', 'guild'), base);
});

test('registration is skipped after a successful save unless forced', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moomie-commands-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'data', 'registered-commands.sha256');
  const hash = commandsHash(commands, 'client', 'guild');

  assert.equal(needsRegistration(hash, statePath), true, 'first start registers');
  saveRegistration(hash, statePath);
  assert.equal(needsRegistration(hash, statePath), false, 'unchanged commands skip');
  assert.equal(needsRegistration(hash, statePath, true), true, 'force re-registers');
  assert.equal(needsRegistration(commandsHash([], 'client', 'guild'), statePath), true, 'changed commands register');
});
