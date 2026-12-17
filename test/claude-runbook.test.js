import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { agentById } from '../bin/agent-data.js';
import { runAgent, runbookEnv } from '../bin/agents.js';
import { launchCommand, runSync } from './helpers/agent-command.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-claude-test-'));
const fakeClaude = path.join(testDir, 'claude');

await fs.writeFile(
  fakeClaude,
  '#!/bin/sh\nprintf \'%s\\n%s\\n%s\' "$ENABLE_CLAUDEAI_MCP_SERVERS" "$CLAUDE_CODE_SUBAGENT_MODEL" "$CLAUDE_CODE_AUTO_MODE_SERVER"\n',
  { mode: 0o755 },
);

after(async () => {
  await fs.rm(testDir, { recursive: true, force: true });
});

function launchClaude(env, binDir = testDir) {
  return runSync(
    launchCommand('claude-code', {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        GATEWAY_URL: 'https://gateway.example',
        API_KEY: 'sk-test',
        ...env,
      },
    }),
  );
}

test('Claude launch disables incompatible claude.ai connectors and the server-side classifier', () => {
  const result = launchClaude({
    MODEL: 'subconscious/main-model',
    CLAUDE_CODE_SUBAGENT_MODEL: '',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'false\nsubconscious/main-model\n0');
});

test('Claude launch passes an independently configured subagent model', () => {
  const result = launchClaude({
    MODEL: 'subconscious/main-model',
    CLAUDE_CODE_SUBAGENT_MODEL: 'subconscious/subagent-model',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'false\nsubconscious/subagent-model\n0');
});

test('an UNSET subagent model follows the launch model', () => {
  const result = launchClaude({
    MODEL: 'subconscious/main-model',
    CLAUDE_CODE_SUBAGENT_MODEL: 'UNSET',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'false\nsubconscious/main-model\n0');
});

test('Claude launch leaves the Claude config folder up to the user', async () => {
  const configBin = path.join(testDir, 'config-bin');
  await fs.mkdir(configBin, { recursive: true });
  await fs.writeFile(
    path.join(configBin, 'claude'),
    '#!/bin/sh\nprintf \'%s\' "$CLAUDE_CONFIG_DIR"\n',
    { mode: 0o755 },
  );
  const { CLAUDE_CONFIG_DIR: _shellConfigDir, ...shellEnv } = process.env;
  const base = {
    PATH: `${configBin}:${process.env.PATH}`,
    GATEWAY_URL: 'https://gateway.example',
    API_KEY: 'sk-test',
    MODEL: 'subconscious/main-model',
    SUBC_CONFIG_DIR: path.join(testDir, 'subc-config'),
  };

  const launched = runSync(
    launchCommand('claude-code', { env: { ...shellEnv, ...base } }),
  );
  assert.equal(launched.status, 0, launched.stderr);
  assert.equal(
    launched.stdout,
    '',
    'subc must not point Claude Code at a config dir of its own',
  );

  const own = runSync(
    launchCommand('claude-code', {
      env: { ...shellEnv, ...base, CLAUDE_CONFIG_DIR: '/custom/claude' },
    }),
  );
  assert.equal(own.status, 0, own.stderr);
  assert.equal(
    own.stdout,
    '/custom/claude',
    'a user-set CLAUDE_CONFIG_DIR passes through verbatim',
  );
});

test('Claude launch picker stays inside the live catalog', async () => {
  const pickerDir = path.join(testDir, 'picker-bin');
  await fs.mkdir(pickerDir, { recursive: true });
  await fs.writeFile(
    path.join(pickerDir, 'claude'),
    [
      '#!/bin/sh',
      'settings=""',
      'while [ $# -gt 0 ]; do',
      '  if [ "$1" = "--settings" ]; then settings="$2"; shift 2; continue; fi',
      '  shift',
      'done',
      "printf '%s\\n%s\\n%s\\n%s\\n%s\\n%s' \\",
      '  "$ANTHROPIC_DEFAULT_OPUS_MODEL" \\',
      '  "$ANTHROPIC_DEFAULT_SONNET_MODEL" \\',
      '  "$ANTHROPIC_DEFAULT_HAIKU_MODEL" \\',
      '  "$ANTHROPIC_DEFAULT_FABLE_MODEL" \\',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter, not a JS template
      '  "${ANTHROPIC_CUSTOM_MODEL_OPTION:-}" \\',
      '  "$settings"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const models = [
    'subconscious/glm-5.3-marathon',
    'subconscious/tim-qwen3.6-27b',
  ];
  const profile = {
    values: {
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'subconscious/deepseek-v4-flash-marathon',
      ANTHROPIC_DEFAULT_FABLE_MODEL: 'subconscious/glm-5.2',
      ANTHROPIC_CUSTOM_MODEL_OPTION: 'subconscious/glm-5.2',
    },
  };
  const env = runbookEnv(
    'sk-test',
    models[0],
    pickerDir,
    profile,
    agentById('claude-code'),
    models,
  );
  const result = runSync(launchCommand('claude-code', { env }));

  assert.equal(result.status, 0, result.stderr);
  const [opus, sonnet, haiku, fable, custom, settingsJson] =
    result.stdout.split('\n');
  assert.equal(opus, 'subconscious/glm-5.3-marathon');
  assert.equal(sonnet, 'subconscious/tim-qwen3.6-27b');
  assert.equal(haiku, 'subconscious/tim-qwen3.6-27b');
  assert.equal(fable, 'subconscious/tim-qwen3.6-27b');
  assert.equal(custom, '');
  const settings = JSON.parse(settingsJson);
  assert.deepEqual(settings.availableModels, models);
  assert.equal(settings.modelPicker.replaceBuiltInOptions, true);
  assert.equal(settingsJson.includes('glm-5.2'), false);
  assert.equal(settingsJson.includes('deepseek-v4-flash-marathon'), false);
});

test('Claude headless launch warns about malformed user MCP entries without rewriting config', async () => {
  const malformed = JSON.stringify({ mcpServers: { bad: { args: ['--x'] } } });
  for (const location of ['config-dir', 'default']) {
    const home = await fs.mkdtemp(path.join(testDir, 'mcp-home-'));
    const bin = await fs.mkdtemp(path.join(testDir, 'mcp-bin-'));
    await fs.writeFile(
      path.join(bin, 'claude'),
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then printf \'2.1.340 (Claude Code)\\n\'; exit 0; fi',
        "printf 'ok\\n'",
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    let configFile;
    let configDir;
    if (location === 'config-dir') {
      configDir = path.join(home, 'claude-personal');
      await fs.mkdir(configDir, { recursive: true });
      await fs.writeFile(path.join(configDir, 'settings.json'), '{}');
      configFile = path.join(configDir, '.claude.json');
    } else {
      configFile = path.join(home, '.claude.json');
    }
    await fs.writeFile(configFile, malformed);
    const { CLAUDE_CONFIG_DIR: _shellConfigDir, ...shellEnv } = process.env;
    const result = spawnSync(
      process.execPath,
      [path.join(ROOT, 'bin/cli.js'), 'claude', 'headless', 'say ok'],
      {
        encoding: 'utf8',
        timeout: 30000,
        env: {
          ...shellEnv,
          HOME: home,
          TMPDIR: testDir,
          PATH: `${bin}:${process.env.PATH}`,
          SUBC_CONFIG_DIR: path.join(home, 'subc'),
          SUBC_DISABLE_UPDATE_CHECK: '1',
          SUBCONSCIOUS_API_KEY: 'sk-test',
          SUBCONSCIOUS_BASE_URL: 'http://127.0.0.1:9',
          SUBCONSCIOUS_MODEL: 'claude-sonnet-5-5',
          SUBCONSCIOUS_MODELS: 'claude-sonnet-5-5',
          NO_COLOR: '1',
          ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}),
        },
      },
    );
    assert.equal(result.status, 0, `${location}: ${result.stderr}`);
    assert.equal(result.stdout.trim(), 'ok', location);
    assert.match(result.stderr, /MCP server "bad"/, location);
    assert.match(result.stderr, /missing command/, location);
    assert.equal(await fs.readFile(configFile, 'utf8'), malformed, location);
  }
});

test('Windows Claude launch warns about malformed user MCP entries', async () => {
  const home = await fs.mkdtemp(path.join(testDir, 'win-mcp-home-'));
  const configDir = path.join(home, 'claude-personal');
  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(path.join(configDir, 'settings.json'), '{}');
  const configFile = path.join(configDir, '.claude.json');
  const malformed = JSON.stringify({ mcpServers: { bad: { args: ['--x'] } } });
  await fs.writeFile(configFile, malformed);

  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const originalError = console.error;
  const originalExitCode = process.exitCode;
  const keys = [
    'HOME',
    'USERPROFILE',
    'CLAUDE_CONFIG_DIR',
    'SUBC_CONFIG_DIR',
    'SUBCONSCIOUS_API_KEY',
    'SUBCONSCIOUS_BASE_URL',
    'SUBCONSCIOUS_MODEL',
    'SUBCONSCIOUS_MODELS',
    'SUBC_DISABLE_UPDATE_CHECK',
  ];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const lines = [];
  console.error = (line) => lines.push(String(line));
  try {
    Object.defineProperty(process, 'platform', {
      value: 'win32',
      configurable: true,
    });
    Object.assign(process.env, {
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: configDir,
      SUBC_CONFIG_DIR: path.join(home, 'subc'),
      SUBCONSCIOUS_API_KEY: '',
      SUBCONSCIOUS_BASE_URL: 'http://127.0.0.1:9',
      SUBCONSCIOUS_MODEL: 'claude-sonnet-5-5',
      SUBCONSCIOUS_MODELS: 'claude-sonnet-5-5',
      SUBC_DISABLE_UPDATE_CHECK: '1',
    });
    const code = await runAgent(agentById('claude-code'), [], {
      profile: { values: {} },
    });
    assert.equal(code, 1, lines.join('\n'));
    assert.ok(
      lines.some(
        (line) => /MCP server "bad"/.test(line) && /missing command/.test(line),
      ),
      lines.join('\n'),
    );
    assert.equal(await fs.readFile(configFile, 'utf8'), malformed);
  } finally {
    Object.defineProperty(process, 'platform', originalPlatform);
    console.error = originalError;
    process.exitCode = originalExitCode;
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});
