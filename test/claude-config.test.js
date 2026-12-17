import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  claudeSourceDir,
  warnMalformedUserMcpServers,
} from '../bin/claude-config.js';

const roots = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function tempHome(prefix) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(home);
  return home;
}

/** A folder plain claude has used: it holds a settings.json. */
function claudeConfigFolder(home) {
  const folder = path.join(home, 'claude-personal');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'settings.json'), '{}');
  return folder;
}

test('claudeSourceDir is ~/.claude unless the user set a Claude config folder', () => {
  const home = tempHome('subc-claude-source-');
  assert.equal(claudeSourceDir({ env: {}, home }), path.join(home, '.claude'));
  assert.equal(
    claudeSourceDir({ env: { CLAUDE_CONFIG_DIR: 'relative/claude' }, home }),
    path.join(home, '.claude'),
    'a relative CLAUDE_CONFIG_DIR still means ~/.claude',
  );
  const stranger = path.join(home, 'not-a-claude-dir');
  fs.mkdirSync(stranger);
  assert.equal(
    claudeSourceDir({ env: { CLAUDE_CONFIG_DIR: stranger }, home }),
    path.join(home, '.claude'),
    'a folder Claude Code has never used still means ~/.claude',
  );
});

test('claudeSourceDir uses a user-set CLAUDE_CONFIG_DIR that names a Claude config', () => {
  const home = tempHome('subc-claude-own-');
  const own = claudeConfigFolder(home);
  assert.equal(claudeSourceDir({ env: { CLAUDE_CONFIG_DIR: own }, home }), own);
});

test('the retired SUBC_CLAUDE_CONFIG_SOURCE override no longer redirects', () => {
  const home = tempHome('subc-claude-source-env-');
  const own = claudeConfigFolder(home);
  assert.equal(
    claudeSourceDir({
      env: { SUBC_CLAUDE_CONFIG_SOURCE: own },
      home,
    }),
    path.join(home, '.claude'),
    'a 6.3-era shell still carrying the source env reads ~/.claude',
  );
});

test('warnMalformedUserMcpServers warns only about stdio entries missing command', () => {
  const home = tempHome('subc-claude-mcp-');
  const configPath = path.join(home, '.claude.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      mcpServers: {
        probe_valid: { type: 'stdio', command: 'node', args: ['server.js'] },
        probe_broken: { type: 'stdio', args: ['server.js'] },
        probe_no_type: { command: '   ' },
        probe_non_string: { type: 'stdio', command: ['node'] },
        probe_http: { type: 'http', url: 'http://127.0.0.1:18081/mcp' },
        probe_sse: { type: 'sse', url: 'http://127.0.0.1:18082/sse' },
      },
    }),
  );
  const lines = [];
  const skipped = warnMalformedUserMcpServers({
    home,
    write: (line) => lines.push(line),
  });
  assert.deepEqual(skipped, [
    'probe_broken',
    'probe_no_type',
    'probe_non_string',
  ]);
  assert.equal(lines.length, 3);
  for (const name of skipped) {
    assert.match(
      lines.find((line) => line.includes(name)),
      /missing command/,
    );
  }
  for (const valid of ['probe_valid', 'probe_http', 'probe_sse']) {
    assert.equal(
      lines.some((line) => line.includes(valid)),
      false,
    );
  }
});

test('warnMalformedUserMcpServers stays silent for absent or unparseable config', () => {
  const home = tempHome('subc-claude-mcp-empty-');
  const lines = [];
  const write = (line) => lines.push(line);
  assert.deepEqual(warnMalformedUserMcpServers({ home, write }), []);
  const configPath = path.join(home, '.claude.json');
  fs.writeFileSync(configPath, '{not json');
  assert.deepEqual(warnMalformedUserMcpServers({ home, write }), []);
  fs.writeFileSync(configPath, JSON.stringify({ mcpServers: [] }));
  assert.deepEqual(warnMalformedUserMcpServers({ home, write }), []);
  assert.deepEqual(lines, []);
});
