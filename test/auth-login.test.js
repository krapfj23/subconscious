import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { pollDeviceLogin, registerDeviceLogin } from '../bin/auth.js';
import { describeNetworkError, resolveProxyForUrl } from '../bin/net.js';

const authModule = fileURLToPath(new URL('../bin/auth.js', import.meta.url));
const cliEntry = fileURLToPath(new URL('../bin/cli.js', import.meta.url));

// Child-process helpers for the proxy behavior tests. The environment of the
// test runner itself may carry proxy variables, so every CLI child gets a
// scrubbed environment and then exactly the scenario under test.
const SCRUBBED_ENV = [
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'NO_PROXY',
  'no_proxy',
  'SUBCONSCIOUS_URL',
  'SUBCONSCIOUS_API_KEY',
];

function childEnv(extra) {
  const env = { ...process.env };
  for (const key of SCRUBBED_ENV) delete env[key];
  return { ...env, SUBC_DISABLE_UPDATE_CHECK: '1', ...extra };
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

async function freePort() {
  const server = http.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function closeServer(server) {
  server.closeAllConnections?.();
  server.close();
}

function runCli(args, { env, timeoutMs = 20000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err, timedOut, text: `${out}\n${err}` });
    });
  });
}

async function tmpConfigDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'subc-proxy-'));
}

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
  assert.match(message, /\(connecting to 127\.0\.0\.1:59999\)$/);
});

test('login failure message still names the host when an abort carries a cause', () => {
  const timeout = new Error('The operation was aborted due to timeout', {
    cause: new Error('socket closed mid-response'),
  });
  timeout.name = 'TimeoutError';
  const message = describeNetworkError(
    timeout,
    'http://127.0.0.1:59999/api/cli/device/token',
  );
  assert.match(message, /socket closed mid-response/);
  assert.match(message, /connecting to 127\.0\.0\.1:59999\)$/);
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

test('login failure message surfaces a cause with an unrecognized code', () => {
  // The measured shape of a self-signed certificate failure: fetch fails
  // with a TLS cause whose code is outside the recognized network codes.
  const cause = Object.assign(new Error('self-signed certificate'), {
    code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
  });
  const error = new TypeError('fetch failed', { cause });
  const message = describeNetworkError(
    error,
    'https://platform.subconscious.dev/api/cli/device/register',
  );
  assert.match(message, /^fetch failed \(self-signed certificate/);
  assert.match(message, /DEPTH_ZERO_SELF_SIGNED_CERT\)/);
});

test('login failure message surfaces a cause with no code', () => {
  const error = new TypeError('fetch failed', {
    cause: new Error('proxy closed the connection during CONNECT'),
  });
  const message = describeNetworkError(
    error,
    'https://platform.subconscious.dev/api/cli/device/register',
  );
  assert.equal(
    message,
    'fetch failed (proxy closed the connection during CONNECT)',
  );
});

// ── Proxy selection (resolveProxyForUrl) ────────────────────────────────────

test('proxy selection honors https_proxy and HTTPS_PROXY for https URLs', () => {
  const target = 'https://platform.subconscious.dev/api/cli/device/register';
  const lower = resolveProxyForUrl(target, {
    https_proxy: 'http://127.0.0.1:3128',
    HTTPS_PROXY: 'http://127.0.0.1:9999',
  });
  assert.equal(lower?.href, 'http://127.0.0.1:3128/');
  const upper = resolveProxyForUrl(target, {
    HTTPS_PROXY: 'http://127.0.0.1:9999',
  });
  assert.equal(upper?.href, 'http://127.0.0.1:9999/');
  assert.equal(resolveProxyForUrl(target, {}), null);
  // Schemeless values are treated as http:// proxies, like curl.
  const schemeless = resolveProxyForUrl(target, {
    https_proxy: '127.0.0.1:3128',
  });
  assert.equal(schemeless?.href, 'http://127.0.0.1:3128/');
});

test('proxy selection falls back to http_proxy and HTTP_PROXY for https URLs', () => {
  const target = 'https://platform.subconscious.dev/api/cli/device/register';
  const lower = resolveProxyForUrl(target, {
    http_proxy: 'http://127.0.0.1:3128',
    HTTP_PROXY: 'http://127.0.0.1:9999',
  });
  assert.equal(lower?.href, 'http://127.0.0.1:3128/');
  const upper = resolveProxyForUrl(target, {
    HTTP_PROXY: 'http://127.0.0.1:9999',
  });
  assert.equal(upper?.href, 'http://127.0.0.1:9999/');
});

test('proxy selection exempts hosts listed in NO_PROXY and no_proxy', () => {
  const target = 'https://platform.subconscious.dev/api/cli/device/register';
  const proxied = {
    https_proxy: 'http://127.0.0.1:3128',
    HTTPS_PROXY: 'http://127.0.0.1:3128',
  };
  assert.equal(
    resolveProxyForUrl(target, {
      ...proxied,
      no_proxy: 'platform.subconscious.dev',
    }),
    null,
  );
  assert.equal(
    resolveProxyForUrl(target, {
      ...proxied,
      NO_PROXY: 'platform.subconscious.dev',
    }),
    null,
  );
  assert.equal(
    resolveProxyForUrl(target, { ...proxied, no_proxy: 'other.test' })?.href,
    'http://127.0.0.1:3128/',
  );
});

test('proxy selection exempts by suffix, wildcard and port in NO_PROXY', () => {
  const proxied = { https_proxy: 'http://127.0.0.1:3128' };
  assert.equal(
    resolveProxyForUrl('https://sub.example.com/x', {
      ...proxied,
      no_proxy: '.example.com',
    }),
    null,
  );
  assert.equal(
    resolveProxyForUrl('https://example.com/x', {
      ...proxied,
      no_proxy: '.example.com',
    }),
    null,
  );
  assert.equal(
    resolveProxyForUrl('https://any.test/x', { ...proxied, no_proxy: '*' }),
    null,
  );
  // Port-scoped entries exempt only that port; https URLs default to 443.
  assert.equal(
    resolveProxyForUrl('https://a.test/x', {
      ...proxied,
      no_proxy: 'a.test:443',
    }),
    null,
  );
  assert.equal(
    resolveProxyForUrl('https://a.test:8443/x', {
      ...proxied,
      no_proxy: 'a.test:443',
    })?.href,
    'http://127.0.0.1:3128/',
  );
  assert.equal(
    resolveProxyForUrl('https://b.test/x', {
      ...proxied,
      no_proxy: 'a.test:443',
    })?.href,
    'http://127.0.0.1:3128/',
  );
});

test('proxy selection ignores https-only variables for http URLs', () => {
  const target = 'http://platform.test/api/cli/device/register';
  const httpsOnly = {
    https_proxy: 'http://127.0.0.1:3128',
    HTTPS_PROXY: 'http://127.0.0.1:3128',
  };
  assert.equal(resolveProxyForUrl(target, httpsOnly), null);
  const both = resolveProxyForUrl(target, {
    ...httpsOnly,
    http_proxy: 'http://127.0.0.1:9998',
  });
  assert.equal(both?.href, 'http://127.0.0.1:9998/');
});

// ── Proxy behavior through the real CLI ─────────────────────────────────────

test('login registration goes through a configured CONNECT proxy', async () => {
  const connects = [];
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    connects.push(req.url);
    socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
    socket.destroy();
  });
  const proxyPort = await listen(proxy);
  const cfg = await tmpConfigDir();
  const platformPort = 9; // nothing listens; only the CONNECT line is asserted
  try {
    const res = await runCli([cliEntry, 'login'], {
      env: childEnv({
        SUBC_CONFIG_DIR: cfg,
        SUBCONSCIOUS_URL: `https://127.0.0.1:${platformPort}`,
        HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
        https_proxy: `http://127.0.0.1:${proxyPort}`,
      }),
    });
    assert.equal(res.timedOut, false, `login child timed out: ${res.text}`);
    assert.ok(
      connects.includes(`127.0.0.1:${platformPort}`),
      `CONNECT lines seen: ${JSON.stringify(connects)}`,
    );
  } finally {
    closeServer(proxy);
    await fs.rm(cfg, { recursive: true, force: true });
  }
});

test('login registration goes through a forward proxy for an http platform', async () => {
  const forwards = [];
  const proxy = http.createServer((req, res) => {
    forwards.push(`${req.method} ${req.url}`);
    res.writeHead(502);
    res.end();
  });
  const proxyPort = await listen(proxy);
  const cfg = await tmpConfigDir();
  const platformPort = await freePort();
  try {
    const res = await runCli([cliEntry, 'login'], {
      env: childEnv({
        SUBC_CONFIG_DIR: cfg,
        SUBCONSCIOUS_URL: `http://127.0.0.1:${platformPort}`,
        http_proxy: `http://127.0.0.1:${proxyPort}`,
        HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
      }),
    });
    assert.equal(res.timedOut, false, `login child timed out: ${res.text}`);
    assert.ok(
      forwards.includes(
        `POST http://127.0.0.1:${platformPort}/api/cli/device/register`,
      ),
      `forwarded lines seen: ${JSON.stringify(forwards)}`,
    );
  } finally {
    closeServer(proxy);
    await fs.rm(cfg, { recursive: true, force: true });
  }
});

test('login bypasses a dead proxy for a host exempted by NO_PROXY', async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    if (String(req.url).endsWith('/register')) {
      res.end(
        JSON.stringify({ device_code: 'device', user_code: 'TEST-4848' }),
      );
      return;
    }
    res.end(JSON.stringify({ key: 'sk-proxy-bypass-test-key' }));
  });
  const port = await listen(server);
  const dead = await freePort();
  const cfg = await tmpConfigDir();
  try {
    const res = await runCli([cliEntry, 'login'], {
      env: childEnv({
        SUBC_CONFIG_DIR: cfg,
        SUBCONSCIOUS_URL: `http://127.0.0.1:${port}`,
        HTTP_PROXY: `http://127.0.0.1:${dead}`,
        http_proxy: `http://127.0.0.1:${dead}`,
        HTTPS_PROXY: `http://127.0.0.1:${dead}`,
        https_proxy: `http://127.0.0.1:${dead}`,
        NO_PROXY: '127.0.0.1',
        no_proxy: '127.0.0.1',
      }),
      timeoutMs: 30000,
    });
    assert.equal(res.code, 0, `login failed: ${res.text}`);
    const config = JSON.parse(
      await fs.readFile(path.join(cfg, 'config.json'), 'utf8'),
    );
    assert.equal(config.subconscious_api_key, 'sk-proxy-bypass-test-key');
  } finally {
    closeServer(server);
    await fs.rm(cfg, { recursive: true, force: true });
  }
});

test('proxy failure messages redact credentials from a CONNECT rejection', async () => {
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    socket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
    socket.destroy();
  });
  const proxyPort = await listen(proxy);
  const cfg = await tmpConfigDir();
  const platformPort = 9; // nothing listens; only the CONNECT rejection is hit
  const credentialed = `http://tes48-proxy-user:tes48-proxy-pass@127.0.0.1:${proxyPort}`;
  try {
    const res = await runCli([cliEntry, 'login'], {
      env: childEnv({
        SUBC_CONFIG_DIR: cfg,
        SUBCONSCIOUS_URL: `https://127.0.0.1:${platformPort}`,
        HTTPS_PROXY: credentialed,
        https_proxy: credentialed,
      }),
    });
    assert.equal(res.timedOut, false, `login child timed out: ${res.text}`);
    assert.equal(res.code, 1, `login should fail: ${res.text}`);
    assert.match(
      res.err,
      /proxy CONNECT failed: HTTP\/1\.1 407 Proxy Authentication Required \(via 127\.0\.0\.1:\d+\)/,
    );
    assert.ok(
      !res.text.includes('tes48-proxy-user'),
      `stderr leaked: ${res.text}`,
    );
    assert.ok(
      !res.text.includes('tes48-proxy-pass'),
      `stderr leaked: ${res.text}`,
    );
  } finally {
    closeServer(proxy);
    await fs.rm(cfg, { recursive: true, force: true });
  }
});

test('proxy failure messages redact credentials from proxy configuration errors', async () => {
  const cfg = await tmpConfigDir();
  try {
    const unsupported = await runCli([cliEntry, 'login'], {
      env: childEnv({
        SUBC_CONFIG_DIR: cfg,
        SUBCONSCIOUS_URL: 'https://platform.subconscious.dev',
        HTTPS_PROXY:
          'socks5://tes48-proxy-user:tes48-proxy-pass@127.0.0.1:1080',
        https_proxy:
          'socks5://tes48-proxy-user:tes48-proxy-pass@127.0.0.1:1080',
      }),
    });
    assert.equal(
      unsupported.timedOut,
      false,
      `child timed out: ${unsupported.text}`,
    );
    assert.match(unsupported.err, /unsupported proxy scheme: socks5:/);
    assert.ok(
      !unsupported.text.includes('tes48-proxy-pass'),
      `stderr leaked: ${unsupported.text}`,
    );

    const invalid = await runCli([cliEntry, 'login'], {
      env: childEnv({
        SUBC_CONFIG_DIR: cfg,
        SUBCONSCIOUS_URL: 'https://platform.subconscious.dev',
        HTTPS_PROXY: 'http://tes48-proxy-user:tes48-proxy-pass@[::1',
        https_proxy: 'http://tes48-proxy-user:tes48-proxy-pass@[::1',
      }),
    });
    assert.equal(invalid.timedOut, false, `child timed out: ${invalid.text}`);
    assert.match(invalid.err, /invalid proxy URL/);
    assert.ok(
      !invalid.text.includes('tes48-proxy-pass'),
      `stderr leaked: ${invalid.text}`,
    );
  } finally {
    await fs.rm(cfg, { recursive: true, force: true });
  }
});
