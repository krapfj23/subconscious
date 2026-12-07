// `subc --help` is where a stuck user looks first. These tests pin the support
// contact the root help advertises and the sections and exit status it keeps.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/cli.js', import.meta.url));

function runRootHelp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subc-help-'));
  try {
    const env = {
      ...process.env,
      SUBC_CONFIG_DIR: dir,
      NO_COLOR: '1',
      SUBC_DISABLE_UPDATE_CHECK: '1',
    };
    return spawnSync(process.execPath, [cli, '--help'], {
      env,
      encoding: 'utf8',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('root help shows the support contact', () => {
  const result = runRootHelp();
  assert.match(
    result.stdout,
    /Questions or feedback\? Contact support@subconscious\.dev\./,
  );
});

test('root help keeps existing sections and exit status', () => {
  const result = runRootHelp();
  assert.equal(result.status, 0);
  for (const section of [
    'Usage',
    'Auth',
    'Profiles',
    'Sessions',
    'Coding agents',
    'Hosts',
    'Options',
    'Examples',
    'Network',
  ]) {
    assert.match(
      result.stdout,
      new RegExp(`^\\s+${section}$`, 'm'),
      `missing section: ${section}`,
    );
  }
});
