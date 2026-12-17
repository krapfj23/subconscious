import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { agentById } from '../bin/agent-data.js';
import { runbookEnv } from '../bin/agents.js';
import { launchCommand, runSync } from './helpers/agent-command.js';

const CLI = fileURLToPath(new URL('../bin/cli.js', import.meta.url));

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

const MAIN_MODEL = 'subconscious/glm-5.3-marathon';
const LIVE_MODELS = [
  MAIN_MODEL,
  'subconscious/tim-qwen3.6-27b',
  'subconscious/deepseek-v4-flash-marathon',
  'subconscious/deepseek-v4.1-flash-marathon',
];
const INHERITED_ENV_KEYS = [
  'API_KEY',
  'CLAUDE_CODE_API_KEY',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'CLAUDE_GATEWAY_URL',
  'GATEWAY_URL',
  'MODEL',
  'SUBCONSCIOUS_API_KEY',
  'SUBCONSCIOUS_BASE_URL',
  'SUBCONSCIOUS_MODEL',
  'SUBCONSCIOUS_MODELS',
  'SUBC_PROFILE',
];

async function runClaudeWithCatalog({ profileValues = {}, env = {}, catalog }) {
  const dir = await fs.mkdtemp(path.join(testDir, 'catalog-'));
  const home = path.join(dir, 'home');
  const config = path.join(dir, 'subc');
  const binDir = path.join(dir, 'bin');
  const marker = path.join(dir, 'launched');
  const envFile = path.join(dir, 'launched-env');
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(path.join(config, 'profiles'), { recursive: true });
  await fs.mkdir(binDir, { recursive: true });
  await fs.writeFile(
    path.join(binDir, 'claude'),
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '2.1.999 (Claude Code)\\n'
  exit 0
fi
printf '%s' "$CLAUDE_CODE_SUBAGENT_MODEL" > '${envFile}'
printf launched > '${marker}'
exit 0
`,
    { mode: 0o755 },
  );

  let catalogRequests = 0;
  const server = http.createServer((req, res) => {
    if (catalog && req.method === 'GET' && req.url === '/v1/models') {
      catalogRequests++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: catalog.map((id) => ({
            id,
            schema_version: '1',
            lifecycle: { status: 'active' },
          })),
        }),
      );
      return;
    }
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'catalog unavailable' }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const gateway = `http://127.0.0.1:${server.address().port}`;
  const values = {
    GATEWAY_URL: gateway,
    API_KEY: 'sk-test',
    MODEL: MAIN_MODEL,
    ...profileValues,
  };
  await fs.writeFile(
    path.join(config, 'profiles', 'default.env'),
    `${Object.entries(values)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n')}\n`,
    { mode: 0o600 },
  );

  const childEnv = { ...process.env };
  for (const key of INHERITED_ENV_KEYS) delete childEnv[key];
  Object.assign(childEnv, {
    PATH: `${binDir}:${process.env.PATH}`,
    HOME: home,
    SUBC_CONFIG_DIR: config,
    SUBC_DISABLE_UPDATE_CHECK: '1',
    ...env,
  });

  const child = spawn(process.execPath, [CLI, 'claude'], {
    cwd: testDir,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('subc claude timed out'));
    }, 15000);
    child.once('error', reject);
    child.once('close', (status) => {
      clearTimeout(timer);
      resolve({ status });
    });
  });
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));

  let launched = false;
  try {
    await fs.access(marker);
    launched = true;
  } catch {
    // The launcher did not run claude.
  }
  const subagentModel = launched ? await fs.readFile(envFile, 'utf8') : '';
  return {
    status: result.status,
    stdout,
    stderr,
    launched,
    subagentModel,
    catalogRequests,
  };
}

test('Claude launch keeps a configured subagent model in the live catalog', async () => {
  const result = await runClaudeWithCatalog({
    catalog: LIVE_MODELS,
    profileValues: {
      CLAUDE_CODE_SUBAGENT_MODEL: 'subconscious/tim-qwen3.6-27b',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.catalogRequests > 0);
  assert.equal(result.launched, true);
  assert.equal(result.subagentModel, 'subconscious/tim-qwen3.6-27b');
});

test('Claude launch rejects an absent subagent model from the environment', async () => {
  const result = await runClaudeWithCatalog({
    catalog: LIVE_MODELS,
    profileValues: {
      CLAUDE_CODE_SUBAGENT_MODEL: 'subconscious/tim-qwen3.6-27b',
    },
    env: { CLAUDE_CODE_SUBAGENT_MODEL: 'subconscious/absent-subagent-model' },
  });
  assert.notEqual(result.status, 0);
  assert.equal(result.launched, false);
  assert.ok(result.catalogRequests > 0);
  assert.match(
    result.stderr,
    /CLAUDE_CODE_SUBAGENT_MODEL subconscious\/absent-subagent-model is not in the live catalog/,
  );
});

test('Claude launch preserves a configured subagent model without a live catalog', async () => {
  const result = await runClaudeWithCatalog({
    catalog: null,
    profileValues: {
      CLAUDE_CODE_SUBAGENT_MODEL: 'subconscious/custom-subagent',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.launched, true);
  assert.equal(result.subagentModel, 'subconscious/custom-subagent');
});
