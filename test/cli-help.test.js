// `subc help config` must agree with the reversed form `subc config help`:
// both print the config command help and exit 0.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/cli.js', import.meta.url));

function runCli(args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subc-help-'));
  try {
    const env = {
      ...process.env,
      SUBC_CONFIG_DIR: dir,
      NO_COLOR: '1',
      SUBC_DISABLE_UPDATE_CHECK: '1',
    };
    delete env.HTTPS_PROXY;
    delete env.https_proxy;
    return spawnSync(process.execPath, [cli, ...args], {
      env,
      encoding: 'utf8',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('subc help config prints the same help as subc config help', () => {
  const direct = runCli(['help', 'config']);
  const reversed = runCli(['config', 'help']);
  assert.equal(reversed.status, 0);
  assert.match(reversed.stdout, /Usage:\n {2}subc config/);
  assert.equal(direct.status, 0);
  assert.equal(direct.stdout, reversed.stdout);
  assert.doesNotMatch(direct.stderr, /Unknown coding agent/);
});
