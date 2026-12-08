import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { pollDeviceLogin, registerDeviceLogin } from '../bin/auth.js';
import { describeNetworkError } from '../bin/net.js';

const authModule = fileURLToPath(new URL('../bin/auth.js', import.meta.url));

test('registerDeviceLogin posts to the platform', async () => {
  const calls = [];
  const data = await registerDeviceLogin(
    'https://platform.example',
    async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        json: async () => ({
          device_code: 'secret',
          user_code: 'ABCD-2345',
          expires_in: 300,
        }),
      };
    },
  );
  assert.equal(
    calls[0].url,
    'https://platform.example/api/cli/device/register',
  );
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(data.user_code, 'ABCD-2345');
});

test('pollDeviceLogin reports pending, then a key', async () => {
  const pending = await pollDeviceLogin(
    'https://platform.example',
    'secret',
    async () => ({
      ok: false,
      json: async () => ({ error: 'authorization_pending' }),
    }),
  );
  assert.deepEqual(pending, { status: 'pending' });

  const approved = await pollDeviceLogin(
    'https://platform.example',
    'secret',
    async () => ({
      ok: true,
      json: async () => ({ key: 'sk-approved-key' }),
    }),
  );
  assert.deepEqual(approved, { status: 'approved', key: 'sk-approved-key' });
});

test('loginCommand saves the polled key', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'subc-login-'));
  const script = `
    import { loginCommand } from ${JSON.stringify(authModule)};
    await loginCommand([], {
      profileName: 'default',
      openBrowser() {},
      fetchImpl: async (url) => {
        if (String(url).endsWith('/register')) {
          return { ok: true, json: async () => ({ device_code: 'secret', user_code: 'ABCD-2345' }) };
        }
        return { ok: true, json: async () => ({ key: 'sk-from-device-login' }) };
      },
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, SUBC_CONFIG_DIR: dir, SUBCONSCIOUS_API_KEY: '' },
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, stderr);
  const config = JSON.parse(
    await fs.readFile(path.join(dir, 'config.json'), 'utf8'),
  );
  assert.equal(config.subconscious_api_key, 'sk-from-device-login');
  await fs.rm(dir, { recursive: true, force: true });
});

test('login failure message includes the cause code and host', () => {
  const cause = Object.assign(new Error('connect ECONNREFUSED'), {
    code: 'ECONNREFUSED',
    address: '127.0.0.1',
    port: 59999,
  });
  const error = new TypeError('fetch failed', { cause });
  const message = describeNetworkError(
    error,
    'https://platform.subconscious.dev/api/cli/device/register',
  );
  assert.match(message, /ECONNREFUSED/);
  assert.match(message, /127\.0\.0\.1:59999/);
});

test('login failure message lists every host from a nested AggregateError', () => {
  const first = Object.assign(new Error('connect ECONNREFUSED 127.0.0.2:443'), {
    code: 'ECONNREFUSED',
  });
  const second = Object.assign(
    new Error('connect ECONNREFUSED 127.0.0.3:443'),
    {
      code: 'ECONNREFUSED',
    },
  );
  const aggregate = new AggregateError([first, second], 'connect ECONNREFUSED');
  const intermediate = new Error('fetch failed', { cause: aggregate });
  const error = new TypeError('fetch failed', { cause: intermediate });
  const message = describeNetworkError(
    error,
    'https://probe.test/api/cli/device/token',
  );
  assert.match(message, /127\.0\.0\.2:443/);
  assert.match(message, /127\.0\.0\.3:443/);
});

test('login failure message keeps plain platform errors unchanged', () => {
  const message = describeNetworkError(
    new Error('Login code expired. Please try again.'),
    'https://platform.subconscious.dev/api/cli/device/token',
  );
  assert.equal(message, 'Login code expired. Please try again.');
});

test('login failure message adds the platform host when the cause has none', () => {
  const timeout = new Error('The operation was aborted due to timeout');
  timeout.name = 'TimeoutError';
  const message = describeNetworkError(
    timeout,
    'http://127.0.0.1:59999/api/cli/device/token',
  );
  assert.match(message, /\(connecting to http:\/\/127\.0\.0\.1:59999/);
});

test('login failure message keeps a top-level network error readable', () => {
  const error = Object.assign(
    new Error('connect ECONNREFUSED 127.0.0.1:18080'),
    { code: 'ECONNREFUSED', address: '127.0.0.1', port: 18080 },
  );
  const message = describeNetworkError(
    error,
    'https://platform.subconscious.dev/api/cli/device/register',
  );
  assert.equal(message, 'connect ECONNREFUSED 127.0.0.1:18080');
});
