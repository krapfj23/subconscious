#!/usr/bin/env node
/**
 * TES-58 regression probe: a headless prompt through subc must reach a
 * loopback provider and its reply must reach the caller, on the OpenCode
 * named by <package-spec>.
 *
 *   node .factory/checks/roundtrip.js <cli-path> <package-spec> <assertion-id>
 *
 *   node .factory/checks/roundtrip.js bin/cli.js opencode-ai@1.2.27 A1
 *   node .factory/checks/roundtrip.js bin/cli.js @opencode/cli@2.4.4 A2
 *
 * The probe runs repo and vendor code only in a disposable Linux Docker
 * container (HML_DISPOSABLE_BOX=1, no volumes, no credentials or home
 * directories passed in), installs the named OpenCode inside it, then
 * disconnects the container from every external network so the launch can
 * talk only to the synthetic loopback provider. Inputs are synthetic; no
 * live configuration is read or printed.
 *
 * Verdicts, per the factory probe protocol:
 *   FACTORY_REGRESSION <id> FAIL  + exit 1  only for the reported symptom
 *   FACTORY_REGRESSION <id> PASS  + exit 0  the expected round trip
 *   anything else                  + exit 2  setup failure or unexpected
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPLY = 'TES58ROUNDTRIP';
const PROMPT = `Reply with the single word ${REPLY}.`;

function fail(message) {
  console.error(`roundtrip: ${message}`);
  process.exit(2);
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 10 * 60 * 1000,
    ...options,
  });
}

function mustRun(command, args, what, options = {}) {
  const result = run(command, args, options);
  if (result.error || result.status !== 0) {
    fail(
      `${what} failed: ${result.error?.message || result.stderr || result.status}`,
    );
  }
  return result;
}

const [cliArg, packageSpec, assertionId] = process.argv.slice(2);
if (!cliArg || !packageSpec || !assertionId) {
  fail('usage: node roundtrip.js <cli-path> <package-spec> <assertion-id>');
}

// The CLI lives in <repo>/bin, whatever the checkout is called.
const cliPath = path.resolve(cliArg);
const repoRoot = path.dirname(path.dirname(cliPath));
if (!fs.existsSync(cliPath)) fail(`no CLI at ${cliArg}`);
// Inside the box the checkout is at /work/repo, so the CLI runs by its
// path relative to the repo root.
const cliInRepo = path.relative(repoRoot, cliPath);

const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'tes58-probe-'));
const container = `tes58-probe-${assertionId.toLowerCase()}-${process.pid}`;
const invocation = `node ${cliArg} opencode headless "${PROMPT}" (with ${packageSpec}, disposable Linux container, loopback provider)`;

const cleanup = () => {
  run('docker', ['rm', '-f', container]);
  fs.rmSync(stage, { recursive: true, force: true });
};
process.on('exit', cleanup);

try {
  // The candidate revision, not the working tree. Some harnesses hand the
  // probe a tree export instead of a git checkout, so when git cannot
  // archive HEAD, fall back to packing the tree itself minus git metadata
  // and installed dependencies — in a clean checkout of the revision the
  // two are the same tree. The tarball goes straight to a file: it can be
  // larger than spawnSync's buffer.
  const tarPath = path.join(stage, 'repo.tar');
  const pack = (command, args) => {
    const tar = fs.openSync(tarPath, 'w');
    try {
      execFileSync(command, args, { stdio: ['ignore', tar, 'ignore'] });
    } finally {
      fs.closeSync(tar);
    }
  };
  let packedFromGit = true;
  try {
    pack('git', ['-C', repoRoot, 'archive', '--format=tar', 'HEAD']);
  } catch {
    packedFromGit = false;
    pack('tar', [
      '-C',
      repoRoot,
      '--exclude=.git',
      '--exclude=node_modules',
      '-cf',
      '-',
      '.',
    ]);
  }
  if (packedFromGit) {
    const revision = run('git', ['-C', repoRoot, 'rev-parse', 'HEAD']);
    console.error(
      `roundtrip: packed revision ${revision.stdout?.trim() || 'HEAD'} of ${repoRoot}`,
    );
  } else {
    console.error(
      `roundtrip: packed the working tree of ${repoRoot} (git could not archive HEAD there)`,
    );
  }

  mustRun('docker', ['info'], 'asking Docker');
  mustRun(
    'docker',
    ['run', '-d', '--name', container, '-e', 'HML_DISPOSABLE_BOX=1', '-w', '/work', 'node:22-bookworm-slim', 'tail', '-f', '/dev/null'],
    'starting the disposable box',
  );
  mustRun('docker', ['cp', path.join(stage, 'repo.tar'), `${container}:/work/repo.tar`], 'copying the checkout');
  mustRun('docker', ['exec', container, 'mkdir', '-p', '/work/repo'], 'preparing the box');
  mustRun('docker', ['exec', container, 'tar', '-xf', '/work/repo.tar', '-C', '/work/repo'], 'unpacking the checkout');

  // The synthetic loopback provider: OpenAI-compatible, logs whether the
  // prompt reached it, always replies with the fixed token.
  fs.writeFileSync(path.join(stage, 'provider.mjs'), [
    "import http from 'node:http';",
    'import fs from \'node:fs\';',
    `const LOG = process.argv[2];`,
    `const REPLY = '${REPLY}';`,
    `const PROMPT = ${JSON.stringify(PROMPT)};`,
    'const log = (line) => fs.appendFileSync(LOG, line + \'\\n\');',
    'const server = http.createServer((req, res) => {',
    "  let body = '';",
    "  req.on('data', (chunk) => { body += chunk; });",
    "  req.on('end', () => {",
    '    log(`${req.method} ${req.url}`);',
    "    if (body.includes(PROMPT)) log('PROMPT_SEEN=1');",
    "    if (req.method === 'GET' && /models\\/?$/.test(req.url)) {",
    "      res.writeHead(200, { 'content-type': 'application/json' });",
    "      res.end(JSON.stringify({ object: 'list', data: [{ id: 'subconscious/glm-5.3-marathon', object: 'model' }] }));",
    '      return;',
    '    }',
    "    if (req.method === 'POST' && /chat\\/completions\\/?$/.test(req.url)) {",
    '      let stream = false;',
    '      try { stream = JSON.parse(body).stream === true; } catch {',
    "        res.writeHead(400).end('{\"error\":\"bad json\"}');",
    '        return;',
    '      }',
    '      const chunk = (delta, finish) =>',
    '        `data: ${JSON.stringify({',
    "          id: 'chatcmpl-synthetic',",
    "          object: 'chat.completion.chunk',",
    '          created: 0,',
    "          model: 'subconscious/glm-5.3-marathon',",
    '          choices: [{ index: 0, delta, finish_reason: finish }],',
    '        })}\\n\\n`;',
    '      if (!stream) {',
    "        res.writeHead(200, { 'content-type': 'application/json' });",
    '        res.end(JSON.stringify({',
    "          id: 'chatcmpl-synthetic',",
    "          object: 'chat.completion',",
    '          created: 0,',
    "          model: 'subconscious/glm-5.3-marathon',",
    '          choices: [{ index: 0, message: { role: \'assistant\', content: REPLY }, finish_reason: \'stop\' }],',
    '        }));',
    '        return;',
    '      }',
    "      res.writeHead(200, { 'content-type': 'text/event-stream' });",
    "      res.write(chunk({ role: 'assistant', content: REPLY }, null));",
    "      res.write(chunk({}, 'stop'));",
    "      res.write('data: [DONE]\\n\\n');",
    '      res.end();',
    '      return;',
    '    }',
    "    res.writeHead(404).end('{\"error\":\"not found\"}');",
    '  });',
    '});',
    "server.listen(8090, '127.0.0.1', () => {",
    "  fs.writeFileSync(LOG, 'provider listening\\n');",
    '});',
    '',
  ].join('\n'));

  // The in-box runner: synthetic env, pinned catalog (no live discovery),
  // the headless prompt through the checkout's CLI entry point.
  fs.writeFileSync(
    path.join(stage, 'runner.sh'),
    [
      '#!/usr/bin/env bash',
      'set -u',
      'LOG=/work/provider.log',
      ': >"$LOG"',
      'node /work/provider.mjs "$LOG" >/work/provider.out 2>/work/provider.err &',
      'PROVIDER_PID=$!',
      'for _ in $(seq 1 50); do',
      '  grep -q listening "$LOG" 2>/dev/null && break',
      '  sleep 0.1',
      'done',
      'export HOME=/tmp/probe-home',
      'mkdir -p "$HOME" /tmp/probe-tmp',
      'export SUBC_CONFIG_DIR="$HOME/subc"',
      'export SUBCONSCIOUS_BASE_URL=http://127.0.0.1:8090',
      'export SUBCONSCIOUS_API_KEY=sk-test',
      'export SUBCONSCIOUS_MODEL=subconscious/glm-5.3-marathon',
      "export SUBCONSCIOUS_MODELS='subconscious/glm-5.3-marathon'",
      'export SUBC_DISABLE_UPDATE_CHECK=1',
      'export TMPDIR=/tmp/probe-tmp',
      'cd /work/repo || exit 90',
      'set +e',
      `node ${cliInRepo} opencode headless '${PROMPT.replaceAll("'", "'\\''")}' >/work/subc.out 2>/work/subc.err`,
      'STATUS=$?',
      'set -e',
      'kill "$PROVIDER_PID" 2>/dev/null || true',
      'wait "$PROVIDER_PID" 2>/dev/null || true',
      "printf 'SUBC_EXIT=%s\\n' \"$STATUS\"",
      "printf 'STDOUT_HAS_REPLY=%s\\n' \"$(grep -c ${REPLY} /work/subc.out || true)\"",
      'exit "$STATUS"',
      '',
    ].join('\n'),
  );

  mustRun('docker', ['cp', path.join(stage, 'provider.mjs'), `${container}:/work/provider.mjs`], 'staging the provider');
  mustRun('docker', ['cp', path.join(stage, 'runner.sh'), `${container}:/work/runner.sh`], 'staging the runner');

  // Dependencies are installed inside the disposable box.
  mustRun(
    'docker',
    ['exec', container, 'npm', 'install', '--no-fund', '--no-audit', '--silent', '-g', packageSpec],
    `installing ${packageSpec}`,
  );

  // The test network is loopback-only from here on.
  mustRun('docker', ['network', 'disconnect', 'bridge', container], 'isolating the box');

  const launch = run('docker', [
    'exec',
    container,
    'bash',
    '/work/runner.sh',
  ]);
  if (launch.error) fail(`the launch could not run: ${launch.error.message}`);

  for (const file of ['subc.out', 'subc.err', 'provider.log']) {
    run('docker', ['cp', `${container}:/work/${file}`, path.join(stage, file)]);
  }
  const stdout = fs.readFileSync(path.join(stage, 'subc.out'), 'utf8');
  const stderr = fs.readFileSync(path.join(stage, 'subc.err'), 'utf8');
  const providerLog = fs.existsSync(path.join(stage, 'provider.log'))
    ? fs.readFileSync(path.join(stage, 'provider.log'), 'utf8')
    : '';
  const summary = launch.stdout || '';

  // A launch that never reached the opencode binary is a staging problem,
  // not the reported symptom.
  if (/could not launch|not found on PATH|requires `bash`/i.test(stderr)) {
    fail(`subc could not launch opencode: ${stderr.slice(0, 500)}`);
  }

  const subcExit = /SUBC_EXIT=(\d+)/.exec(summary)?.[1];
  if (subcExit === undefined) {
    fail(`the in-box runner produced no result: ${summary.slice(0, 500)}`);
  }
  const promptSeen = providerLog.includes('PROMPT_SEEN=1');
  const replySeen = stdout.includes(REPLY);

  if (subcExit === '0' && promptSeen && replySeen) {
    console.log(`FACTORY_REGRESSION ${assertionId} PASS ${invocation}`);
    process.exit(0);
  }
  console.error(`exit=${subcExit} prompt_reached_provider=${promptSeen} reply_reached_caller=${replySeen}`);
  console.error(`opencode stderr: ${stderr.slice(0, 800)}`);
  console.log(`FACTORY_REGRESSION ${assertionId} FAIL ${invocation}`);
  process.exit(1);
} catch (error) {
  fail(error.message);
}
