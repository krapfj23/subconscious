import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { agentById } from '../bin/agent-data.js';
import { runAgent, runbookEnv } from '../bin/agents.js';
import { launchCommand, runSync } from './helpers/agent-command.js';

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

const LIVE_MAIN = 'subconscious/glm-5.3-marathon';
const LIVE_ALT = 'subconscious/tim-qwen3.6-27b';
const ABSENT_SUBAGENT = 'subconscious/absent-model';
const recordingClaude = [
  '#!/bin/sh',
  'if [ "$1" = "--version" ]; then',
  '  echo "2.1.341 (Claude Code)"',
  '  exit 0',
  'fi',
  'if [ -n "$TEST_CLAUDE_RECORD" ]; then',
  '  printf "%s\\n%s\\n" "$ANTHROPIC_MODEL" "$CLAUDE_CODE_SUBAGENT_MODEL" > "$TEST_CLAUDE_RECORD"',
  'fi',
  'exit 0',
  '',
].join('\n');

const ISOLATED_ENV_KEYS = [
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'CLAUDE_CODE_API_KEY',
  'SUBCONSCIOUS_MODELS',
  'SUBCONSCIOUS_MODEL',
  'SUBCONSCIOUS_BASE_URL',
  'SUBCONSCIOUS_API_KEY',
  'MODEL',
  'API_KEY',
  'GATEWAY_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'TEST_CLAUDE_RECORD',
  'PATH',
];

async function withClaudeEnv(overrides, run) {
  const keys = [...new Set([...ISOLATED_ENV_KEYS, ...Object.keys(overrides)])];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of ISOLATED_ENV_KEYS) {
      if (key !== 'PATH') delete process.env[key];
    }
    Object.assign(process.env, overrides);
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function startCatalogServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

async function prepareRecordingClaude(label) {
  const dir = await fs.mkdtemp(path.join(testDir, `${label}-`));
  const binDir = path.join(dir, 'bin');
  await fs.mkdir(binDir);
  await fs.writeFile(path.join(binDir, 'claude'), recordingClaude, {
    mode: 0o755,
  });
  return { dir, binDir, record: path.join(dir, 'record') };
}

test('Claude launch rejects an explicit subagent model absent from the live catalog before spawning', async () => {
  const { dir, binDir, record } = await prepareRecordingClaude('reject');
  let messageRequests = 0;
  const catalog = await startCatalogServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            {
              id: LIVE_MAIN,
              schema_version: '1',
              lifecycle: { status: 'active' },
            },
            {
              id: LIVE_ALT,
              schema_version: '1',
              lifecycle: { status: 'active' },
            },
          ],
        }),
      );
      return;
    }
    messageRequests += 1;
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  try {
    for (const fromProfile of [false, true]) {
      const values = {
        GATEWAY_URL: catalog.url,
        API_KEY: 'sk-test',
        MODEL: LIVE_MAIN,
      };
      if (fromProfile) values.CLAUDE_CODE_SUBAGENT_MODEL = ABSENT_SUBAGENT;
      const overrides = {
        PATH: `${binDir}:${process.env.PATH || ''}`,
        TEST_CLAUDE_RECORD: record,
        ...(fromProfile ? {} : { CLAUDE_CODE_SUBAGENT_MODEL: ABSENT_SUBAGENT }),
      };
      await withClaudeEnv(overrides, async () => {
        await assert.rejects(
          runAgent(agentById('claude-code'), ['headless', 'hello'], {
            profile: {
              name: 'default',
              path: path.join(dir, 'default.env'),
              values,
            },
          }),
          /CLAUDE_CODE_SUBAGENT_MODEL 'subconscious\/absent-model' is not in the live model catalog/,
        );
      });
    }
    await assert.rejects(fs.access(record));
    assert.equal(messageRequests, 0);
  } finally {
    await catalog.close();
  }
});

test('Claude launch keeps a live catalog subagent model and follows the main model when UNSET or blank', async () => {
  const { dir, binDir, record } = await prepareRecordingClaude('present');
  const catalog = await startCatalogServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            {
              id: LIVE_MAIN,
              schema_version: '1',
              lifecycle: { status: 'active' },
            },
            {
              id: LIVE_ALT,
              schema_version: '1',
              lifecycle: { status: 'active' },
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  try {
    for (const [configured, expectedSubagent] of [
      [LIVE_ALT, LIVE_ALT],
      ['UNSET', LIVE_MAIN],
      ['', LIVE_MAIN],
    ]) {
      await fs.rm(record, { force: true });
      await withClaudeEnv(
        {
          PATH: `${binDir}:${process.env.PATH || ''}`,
          TEST_CLAUDE_RECORD: record,
          CLAUDE_CODE_SUBAGENT_MODEL: configured,
        },
        async () => {
          const code = await runAgent(
            agentById('claude-code'),
            ['headless', 'hello'],
            {
              profile: {
                name: 'default',
                path: path.join(dir, 'default.env'),
                values: {
                  GATEWAY_URL: catalog.url,
                  API_KEY: 'sk-test',
                  MODEL: LIVE_MAIN,
                },
              },
            },
          );
          assert.equal(code, 0);
        },
      );
      const [mainModel, subagentModel] = (await fs.readFile(record, 'utf8'))
        .trim()
        .split('\n');
      assert.equal(mainModel, LIVE_MAIN, configured);
      assert.equal(subagentModel, expectedSubagent, configured);
    }
  } finally {
    await catalog.close();
  }
});

test('Claude launch passes an explicit subagent model through when the live catalog is unavailable', async () => {
  const { dir, binDir, record } = await prepareRecordingClaude('offline');
  const catalog = await startCatalogServer((_req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end('{"error":"catalog unavailable"}');
  });
  try {
    await withClaudeEnv(
      {
        PATH: `${binDir}:${process.env.PATH || ''}`,
        TEST_CLAUDE_RECORD: record,
        CLAUDE_CODE_SUBAGENT_MODEL: ABSENT_SUBAGENT,
      },
      async () => {
        const code = await runAgent(
          agentById('claude-code'),
          ['headless', 'hello'],
          {
            profile: {
              name: 'default',
              path: path.join(dir, 'default.env'),
              values: {
                GATEWAY_URL: catalog.url,
                API_KEY: 'sk-test',
                MODEL: LIVE_MAIN,
              },
            },
          },
        );
        assert.equal(code, 0);
      },
    );
    const [mainModel, subagentModel] = (await fs.readFile(record, 'utf8'))
      .trim()
      .split('\n');
    assert.equal(mainModel, LIVE_MAIN);
    assert.equal(subagentModel, ABSENT_SUBAGENT);
  } finally {
    await catalog.close();
  }
});
