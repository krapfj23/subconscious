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

function warningsFor(options) {
  const lines = [];
  const skipped = warnMalformedUserMcpServers({
    ...options,
    write: (line) => lines.push(line),
  });
  return { lines, skipped };
}

test('warnMalformedUserMcpServers reads CLAUDE_CONFIG_DIR and warns without rewriting', () => {
  const home = tempHome('subc-claude-mcp-own-');
  const configDir = claudeConfigFolder(home);
  const file = path.join(configDir, '.claude.json');
  const content = `${JSON.stringify(
    {
      mcpServers: {
        missing: { args: ['--x'] },
        blank: { command: '   ' },
        numeric: { command: 42 },
      },
    },
    null,
    2,
  )}\n`;
  fs.writeFileSync(file, content);

  const { lines, skipped } = warningsFor({
    env: { CLAUDE_CONFIG_DIR: configDir },
    home,
  });
  assert.deepEqual(skipped, ['missing', 'blank', 'numeric']);
  assert.equal(lines.length, 3);
  for (const [index, name] of skipped.entries()) {
    assert.match(lines[index], new RegExp(`"${name}"`));
    assert.match(lines[index], /MCP/);
    assert.match(lines[index], /missing command/);
    assert.ok(lines[index].includes(file));
  }
  assert.equal(
    fs.readFileSync(file, 'utf8'),
    content,
    'warning must not rewrite the Claude config',
  );
});

test('warnMalformedUserMcpServers warns from ~/.claude.json and leaves valid entries alone', () => {
  const home = tempHome('subc-claude-mcp-default-');
  const file = path.join(home, '.claude.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      mcpServers: {
        local: { type: 'stdio', command: 'node' },
        untyped: { command: 'node' },
        remote: { type: 'http', url: 'http://127.0.0.1:18081/mcp' },
        events: { type: 'sse', url: 'http://127.0.0.1:18082/sse' },
      },
    }),
  );
  const clean = warningsFor({ env: {}, home });
  assert.deepEqual(clean.skipped, []);
  assert.deepEqual(clean.lines, []);

  const malformed = JSON.stringify({
    mcpServers: { bad: { args: ['--x'] } },
  });
  fs.writeFileSync(file, malformed);
  for (const env of [{}, { CLAUDE_CONFIG_DIR: 'relative/claude' }]) {
    const { lines, skipped } = warningsFor({ env, home });
    assert.deepEqual(skipped, ['bad']);
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes(file));
  }
  assert.equal(fs.readFileSync(file, 'utf8'), malformed);
});

test('warnMalformedUserMcpServers stays silent on missing or invalid Claude config', () => {
  const home = tempHome('subc-claude-mcp-silent-');
  const file = path.join(home, '.claude.json');

  const missing = warningsFor({ env: {}, home });
  assert.deepEqual(missing.skipped, []);
  assert.deepEqual(missing.lines, []);
  assert.equal(fs.existsSync(file), false);

  const invalid = '{not json';
  fs.writeFileSync(file, invalid);
  const broken = warningsFor({ env: {}, home });
  assert.deepEqual(broken.skipped, []);
  assert.deepEqual(broken.lines, []);
  assert.equal(fs.readFileSync(file, 'utf8'), invalid);
});
