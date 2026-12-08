/**
 * Network-error reporting and proxy support for the login flow.
 *
 * Node's fetch collapses every network failure to a bare TypeError
 * ("fetch failed") and hides the real cause on error.cause, sometimes
 * nested several levels deep (AggregateError for multi-address hosts).
 * describeNetworkError turns such a thrown error into the message the
 * CLI should print: the original message plus the underlying network
 * causes with their code and host.
 *
 * proxyFetch honors the HTTP(S)_PROXY/NO_PROXY environment variables,
 * which the global fetch ignores: it resolves the proxy for the request
 * URL (resolveProxyForUrl), tunnels https requests through an HTTP CONNECT
 * using only Node's own net/tls/http/https modules, and falls back to the
 * global fetch unchanged when no proxy applies.
 */

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';
import tls from 'node:tls';

const NETWORK_CODES =
  /^(?:EAI_[A-Z0-9_]+|ENOTFOUND|ECONNREFUSED|ECONNRESET|ECONNABORTED|EPIPE|ETIMEDOUT|ENETUNREACH|ENETDOWN|EHOSTUNREACH|EHOSTDOWN|EPROTO|UND_ERR_[A-Z0-9_]+)$/;
const MAX_CAUSES = 16;
const MAX_DEPTH = 8;

function isObject(value) {
  return value !== null && typeof value === 'object';
}

function isNetworkError(error) {
  return (
    isObject(error) &&
    typeof error.code === 'string' &&
    NETWORK_CODES.test(error.code)
  );
}

function urlHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

function renderNetworkCause(error, url) {
  let message = String(error?.message ?? error.code ?? error);
  const host = error.hostname || error.address || urlHost(url);
  if (host && !message.includes(host)) {
    message += error.port == null ? ` ${host}` : ` ${host}:${error.port}`;
  }
  return message;
}

// A cause outside the recognized network codes still carries information the
// user needs (TLS failures, unexpected socket errors): render its message
// and, when it has one, its code.
function renderOtherCause(error) {
  const message = String(error?.message ?? '');
  if (message === '') return null;
  const code = typeof error.code === 'string' ? error.code : '';
  if (code !== '' && !message.includes(code)) return `${message} (${code})`;
  return message;
}

// A cause is worth surfacing when it names a code or says something the
// top-level message does not already say.
function isOtherCause(error, topMessage) {
  return (
    typeof error.message === 'string' &&
    error.message !== '' &&
    ((typeof error.code === 'string' && error.code !== '') ||
      error.message !== topMessage)
  );
}

function collectNetworkCauses(
  error,
  url,
  causes,
  others,
  seen,
  depth,
  topMessage,
) {
  if (
    !isObject(error) ||
    depth > MAX_DEPTH ||
    seen.has(error) ||
    causes.length + others.length >= MAX_CAUSES
  ) {
    return;
  }
  seen.add(error);
  if (Array.isArray(error.errors) && error.errors.length > 0) {
    for (const child of error.errors) {
      collectNetworkCauses(
        child,
        url,
        causes,
        others,
        seen,
        depth + 1,
        topMessage,
      );
    }
  } else if (isNetworkError(error)) {
    const rendered = renderNetworkCause(error, url);
    if (!causes.includes(rendered)) causes.push(rendered);
  } else if (depth > 0 && isOtherCause(error, topMessage)) {
    const rendered = renderOtherCause(error);
    if (
      rendered !== null &&
      !causes.includes(rendered) &&
      !others.includes(rendered)
    ) {
      others.push(rendered);
    }
  }
  collectNetworkCauses(
    error.cause,
    url,
    causes,
    others,
    seen,
    depth + 1,
    topMessage,
  );
}

/**
 * Message for a login failure. Every underlying network cause is listed with
 * its code and host, and an AggregateError's per-address errors are all
 * reported; a cause outside the recognized network codes (a TLS failure, an
 * unexpected socket error) is appended with its message and code instead of
 * being dropped. Errors that carry no cause — expired codes, platform
 * responses, the 5-minute poll timeout — come back unchanged, and an
 * abort/timeout always names the host it was connecting to.
 */
export function describeNetworkError(error, url) {
  if (!isObject(error)) return error == null ? '' : String(error);
  const causes = [];
  const others = [];
  collectNetworkCauses(
    error,
    url,
    causes,
    others,
    new Set(),
    0,
    String(error.message ?? ''),
  );
  if ((error.name === 'TimeoutError' || error.name === 'AbortError') && url) {
    const host = urlHost(url);
    if (host && !String(error.message).includes(host)) {
      const rendered = `connecting to ${host}`;
      if (!causes.includes(rendered) && !others.includes(rendered)) {
        others.push(rendered);
      }
    }
  }
  const entries = [...causes, ...others];
  if (entries.length === 0) return error.message;
  if (
    isNetworkError(error) &&
    !(Array.isArray(error.errors) && error.errors.length > 0)
  ) {
    return entries.join('; ');
  }
  return `${error.message} (${entries.join('; ')})`;
}

// ── Proxy support (HTTP(S)_PROXY / NO_PROXY) ────────────────────────────────

function firstEnv(env, ...names) {
  for (const name of names) {
    const value = env?.[name];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}

function effectivePort(url) {
  return url.port || (url.protocol === 'https:' ? '443' : '80');
}

function isNoProxyExempt(hostname, port, noProxy) {
  const host = hostname.toLowerCase();
  for (const raw of String(noProxy).split(/[\s,]+/)) {
    const entry = raw.toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    let entryHost = entry;
    let entryPort = '';
    const scoped = /^(.*):(\d+)$/.exec(entry);
    if (scoped && !scoped[1].includes('[')) {
      entryHost = scoped[1];
      entryPort = scoped[2];
    }
    if (entryPort && entryPort !== port) continue;
    if (entryHost.startsWith('.')) {
      if (host === entryHost.slice(1) || host.endsWith(entryHost)) return true;
    } else if (host === entryHost) {
      return true;
    }
  }
  return false;
}

/**
 * Resolve the proxy for a request URL from the environment, following the
 * curl/undici conventions: https targets use https_proxy ?? HTTPS_PROXY with
 * the http_proxy/HTTP_PROXY fallback, http targets use http_proxy/HTTP_PROXY
 * only, and lowercase wins within each pair. NO_PROXY/no_proxy entries
 * (exact host, dot-leading suffix, port-scoped, or `*`) exempt the target
 * from proxying. Schemeless values are read as http:// proxies. Returns the
 * proxy URL, or null when the request should go directly.
 */
export function resolveProxyForUrl(requestUrl, env = process.env) {
  let target;
  try {
    target = new URL(requestUrl);
  } catch {
    return null;
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return null;
  const noProxy = firstEnv(env, 'no_proxy', 'NO_PROXY');
  if (
    noProxy &&
    isNoProxyExempt(target.hostname, effectivePort(target), noProxy)
  ) {
    return null;
  }
  const raw =
    target.protocol === 'https:'
      ? firstEnv(env, 'https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY')
      : firstEnv(env, 'http_proxy', 'HTTP_PROXY');
  if (raw == null) return null;
  const value = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)
    ? raw
    : `http://${raw}`;
  let proxyUrl;
  try {
    proxyUrl = new URL(value);
  } catch {
    // Never echo the raw value: it may carry credentials. Quote at most the
    // scheme token that precedes the first colon.
    const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*:)/.exec(raw)?.[1] ?? '';
    throw new Error(
      scheme ? `invalid proxy URL (${scheme})` : 'invalid proxy URL',
    );
  }
  if (proxyUrl.protocol !== 'http:' && proxyUrl.protocol !== 'https:') {
    throw new Error(`unsupported proxy scheme: ${proxyUrl.protocol}`);
  }
  return proxyUrl;
}

function abortReason(signal) {
  return signal?.reason ?? new Error('This operation was aborted');
}

function proxyAuthorization(proxyUrl) {
  const username = decodeURIComponent(proxyUrl.username || '');
  if (!username) return null;
  const password = decodeURIComponent(proxyUrl.password || '');
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

// Opens a connection to the proxy itself (TLS when the proxy URL is https://).
function connectToProxy(proxyUrl, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const port =
      Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80);
    const socket =
      proxyUrl.protocol === 'https:'
        ? tls.connect({
            host: proxyUrl.hostname,
            port,
            servername: proxyUrl.hostname,
          })
        : net.connect({ host: proxyUrl.hostname, port });
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(signal?.aborted ? abortReason(signal) : error);
    };
    const onAbort = () => fail(abortReason(signal));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    socket.once('error', fail);
    socket.once(
      proxyUrl.protocol === 'https:' ? 'secureConnect' : 'connect',
      () => {
        if (settled) return;
        settled = true;
        socket.removeListener('error', fail);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(socket);
      },
    );
  });
}

// Performs the CONNECT handshake on an established proxy connection and
// returns the raw tunnel socket.
function requestTunnel(socket, proxyUrl, host, port, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer = Buffer.alloc(0);
    const fail = (error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(signal?.aborted ? abortReason(signal) : error);
    };
    const onAbort = () => fail(abortReason(signal));
    const onClose = () =>
      fail(new Error('proxy closed the connection during CONNECT'));
    const onData = (chunk) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) {
        if (buffer.length > 8192)
          fail(new Error('proxy CONNECT response was malformed'));
        return;
      }
      const statusLine =
        buffer.subarray(0, end).toString('latin1').split('\r\n')[0] ?? '';
      const status = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(statusLine);
      if (!status) {
        fail(new Error(`proxy CONNECT response was malformed: ${statusLine}`));
        return;
      }
      if (Number(status[1]) < 200 || Number(status[1]) > 299) {
        fail(
          new Error(
            // The proxy URL may carry credentials; identify it by host only.
            `proxy CONNECT failed: ${statusLine} (via ${proxyUrl.host})`,
          ),
        );
        return;
      }
      settled = true;
      socket.removeListener('error', fail);
      socket.removeListener('close', onClose);
      socket.removeListener('data', onData);
      if (signal) signal.removeEventListener('abort', onAbort);
      const rest = buffer.subarray(end + 4);
      if (rest.length > 0) socket.unshift(rest);
      resolve(socket);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    socket.once('error', fail);
    socket.once('close', onClose);
    socket.on('data', onData);
    const lines = [`CONNECT ${host}:${port} HTTP/1.1`, `Host: ${host}:${port}`];
    const authorization = proxyAuthorization(proxyUrl);
    if (authorization) lines.push(`Proxy-Authorization: ${authorization}`);
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
  });
}

// Upgrades a CONNECT tunnel socket to TLS for an https target.
function startTls(rawSocket, host, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      rawSocket.destroy();
      reject(abortReason(signal));
      return;
    }
    const socket = tls.connect({ socket: rawSocket, servername: host });
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      rawSocket.destroy();
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(signal?.aborted ? abortReason(signal) : error);
    };
    const onAbort = () => fail(abortReason(signal));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    socket.once('error', fail);
    socket.once('secureConnect', () => {
      if (settled) return;
      settled = true;
      socket.removeListener('error', fail);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(socket);
    });
  });
}

function hasHeader(headers, name) {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

// The global fetch decompresses responses; http.request does not, so ask for
// an uncompressed response unless the caller chose an encoding itself.
function requestHeaders(init, extraHeaders = {}) {
  const headers = {};
  const source = init?.headers;
  if (source) {
    if (
      typeof source.forEach === 'function' &&
      typeof source.get === 'function'
    ) {
      source.forEach((value, name) => {
        headers[name] = value;
      });
    } else {
      Object.assign(headers, source);
    }
  }
  if (!hasHeader(headers, 'accept-encoding'))
    headers['accept-encoding'] = 'identity';
  return { ...headers, ...extraHeaders };
}

// Wraps an http.ClientResponse in a fetch-compatible Response.
function toFetchResponse(res) {
  const headers = {};
  for (const [name, value] of Object.entries(res.headers)) {
    headers[name] = Array.isArray(value) ? value.join(', ') : value;
  }
  const status = res.statusCode ?? 200;
  const emptyBody = status === 204 || status === 205 || status === 304;
  return new Response(emptyBody ? null : Readable.toWeb(res), {
    status,
    statusText: res.statusMessage ?? '',
    headers,
  });
}

// Sends one request over an already-established socket through a one-shot
// agent, so the connection is never pooled or reused.
function requestOverSocket(
  protocol,
  requestOptions,
  socket,
  init,
  signal,
  extraHeaders,
) {
  return new Promise((resolve, reject) => {
    const agent = new (protocol === 'https:' ? https.Agent : http.Agent)({
      keepAlive: false,
    });
    agent.createConnection = () => socket;
    const req = (protocol === 'https:' ? https : http).request({
      ...requestOptions,
      method: init?.method ?? 'GET',
      headers: requestHeaders(init, extraHeaders),
      agent,
    });
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(signal?.aborted ? abortReason(signal) : error);
    };
    const onAbort = () => req.destroy(abortReason(signal));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    req.once('error', fail);
    req.once('response', (res) => {
      if (settled) return;
      settled = true;
      // The abort listener stays attached for the signal's lifetime: an
      // abort while the body is still streaming must destroy the request
      // so json()/text() reject with the abort reason, like the global fetch.
      resolve(toFetchResponse(res));
    });
    if (signal?.aborted) req.destroy(abortReason(signal));
    if (init?.body != null) req.write(init.body);
    req.end();
  });
}

// fetch wraps network failures in a TypeError with the cause attached; mirror
// that on the proxied path so both paths report the same shape. Other errors
// (proxy CONNECT failures, aborts, timeouts) keep their own messages.
function wrapLikeFetch(error) {
  if (isNetworkError(error)) {
    return new TypeError('fetch failed', { cause: error });
  }
  return error;
}

async function fetchViaProxy(target, init, proxyUrl) {
  const signal = init?.signal;
  try {
    if (target.protocol === 'https:') {
      const port = effectivePort(target);
      const proxySocket = await connectToProxy(proxyUrl, signal);
      const tunnel = await requestTunnel(
        proxySocket,
        proxyUrl,
        target.hostname,
        port,
        signal,
      );
      const socket = await startTls(tunnel, target.hostname, signal);
      return await requestOverSocket(
        'https:',
        {
          host: target.hostname,
          port: Number(port),
          path: `${target.pathname}${target.search}`,
        },
        socket,
        init,
        signal,
      );
    }
    // http target: forward-proxy form, the absolute URI goes to the proxy.
    const authorization = proxyAuthorization(proxyUrl);
    const extraHeaders = { Host: target.host };
    if (authorization) extraHeaders['Proxy-Authorization'] = authorization;
    const socket = await connectToProxy(proxyUrl, signal);
    return await requestOverSocket(
      'http:',
      {
        host: proxyUrl.hostname,
        port: Number(proxyUrl.port) || 80,
        path: target.href,
      },
      socket,
      init,
      signal,
      extraHeaders,
    );
  } catch (error) {
    throw wrapLikeFetch(error);
  }
}

/**
 * fetch for platform requests that honors the HTTP(S)_PROXY/NO_PROXY
 * environment variables the global fetch ignores. With no proxy configured
 * for the URL this is exactly the global fetch.
 */
export async function proxyFetch(requestUrl, init = {}) {
  const proxyUrl = resolveProxyForUrl(requestUrl, process.env);
  if (!proxyUrl) return fetch(requestUrl, init);
  return fetchViaProxy(new URL(requestUrl), init, proxyUrl);
}
