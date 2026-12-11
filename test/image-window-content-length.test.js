// Content-Length and the image window: trimming shrinks the request body, so
// a length the caller declared for the original body must not survive it.
// Node's fetch refuses to send a request whose body does not match its
// declared Content-Length, so the trimmed request would never reach the
// gateway at all.

import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import {
  IMAGE_LABEL,
  MAX_IMAGES,
  windowFetch,
} from '../bin/runbook/image-window/window.js';

const MODEL = 'subconscious/deepseek-v4.1-flash-marathon';
const TEXT = 'screenshot reply — keep é ✂';

// One user message holding `count` screenshots after UTF-8 text, so the
// request's byte length differs from its string length.
function screenshotBody(count = MAX_IMAGES + 1) {
  return JSON.stringify({
    model: MODEL,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: TEXT },
          ...Array.from({ length: count }, (_, n) => ({
            type: 'image_url',
            image_url: { url: `data:image/png;base64,${'A'.repeat(24)}${n}` },
          })),
        ],
      },
    ],
  });
}

function contentOf(body) {
  return JSON.parse(body).messages[0].content;
}

function recordingFetch() {
  const calls = [];
  const fetchFn = async (input, init) => {
    calls.push({ input, init });
    return new Response('{}');
  };
  return { calls, fetchFn };
}

test('a trimmed request reaches a loopback server with the length of its new body', async () => {
  const seen = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks);
      seen.push({
        contentLength: request.headers['content-length'],
        bytes: raw.length,
        content: contentOf(raw.toString('utf8')),
      });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
    });
  });
  server.requestTimeout = 10000;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const body = screenshotBody();
    const response = await windowFetch(fetch)(
      `http://127.0.0.1:${server.address().port}/v1/chat/completions`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          // The byte length of the body the caller built.
          'content-length': String(Buffer.byteLength(body)),
        },
        body,
        signal: AbortSignal.timeout(10000),
      },
    );
    assert.equal(response.status, 200);
    assert.equal(seen.length, 1);
    // The recipient saw the length of the body it actually received...
    assert.equal(Number(seen[0].contentLength), seen[0].bytes);
    // ...and that body was the trimmed one.
    assert.equal(
      seen[0].content.filter((part) => part.type === 'image_url').length,
      MAX_IMAGES,
    );
    assert.ok(seen[0].content.some((part) => part.text === IMAGE_LABEL));
    assert.equal(
      seen[0].content.find((part) => part.type === 'text')?.text,
      TEXT,
    );
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('trimming drops the stale content length from every header form and preserves the rest', async () => {
  const body = screenshotBody();
  const staleLength = String(Buffer.byteLength(body));
  const forms = [
    [
      'plain object',
      { 'Content-Length': staleLength, Authorization: 'Bearer dummy' },
    ],
    [
      'pair array',
      [
        ['content-length', staleLength],
        ['authorization', 'Bearer dummy'],
      ],
    ],
    [
      'Headers instance',
      new Headers({
        'content-length': staleLength,
        Authorization: 'Bearer dummy',
      }),
    ],
  ];
  for (const [name, headers] of forms) {
    const { calls, fetchFn } = recordingFetch();
    await windowFetch(fetchFn)('https://gateway.example/v1/chat/completions', {
      method: 'POST',
      headers,
      body,
    });
    // The stale length is gone and everything else survives.
    assert.equal(
      new Headers(calls[0].init.headers).has('content-length'),
      false,
      name,
    );
    assert.equal(
      new Headers(calls[0].init.headers).get('authorization'),
      'Bearer dummy',
      name,
    );
    // The caller's own header container is untouched.
    assert.equal(new Headers(headers).get('content-length'), staleLength, name);
  }
  // With no stale length to drop, the caller's headers pass by reference.
  const headers = { authorization: 'Bearer dummy' };
  const { calls, fetchFn } = recordingFetch();
  await windowFetch(fetchFn)('https://gateway.example/v1/chat/completions', {
    method: 'POST',
    headers,
    body,
  });
  assert.equal(calls[0].init.headers, headers);
});

test('trimming drops the stale content length inherited from a Request input', async () => {
  const body = screenshotBody();
  const request = new Request('https://gateway.example/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Length': String(Buffer.byteLength(body)),
      Authorization: 'Bearer dummy',
    },
    body,
  });
  const { calls, fetchFn } = recordingFetch();
  await windowFetch(fetchFn)(request, { body });
  assert.equal(calls.length, 1);
  // fetch replaces a Request's headers with init.headers, so the wrapper has
  // to hand it the inherited headers minus the stale length.
  const sent = new Headers(calls[0].init.headers);
  assert.equal(sent.has('content-length'), false);
  assert.equal(sent.get('authorization'), 'Bearer dummy');
  // The caller's Request is neither consumed nor modified.
  assert.equal(
    request.headers.get('content-length'),
    String(Buffer.byteLength(body)),
  );
  assert.equal(request.bodyUsed, false);
});

test('a request the wrapper does not trim keeps its exact identity', async () => {
  const { calls, fetchFn } = recordingFetch();
  const url = 'https://gateway.example/v1/chat/completions';
  const init = {
    method: 'POST',
    headers: { 'Content-Length': '123', Authorization: 'Bearer dummy' },
    body: screenshotBody(MAX_IMAGES), // At the cap: nothing to trim.
  };
  await windowFetch(fetchFn)(url, init);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input, url);
  assert.equal(calls[0].init, init);
  assert.equal(init.headers['Content-Length'], '123');
});
