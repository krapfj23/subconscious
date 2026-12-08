/**
 * Network-error reporting for the login flow.
 *
 * Node's fetch collapses every network failure to a bare TypeError
 * ("fetch failed") and hides the real cause on error.cause, sometimes
 * nested several levels deep (AggregateError for multi-address hosts).
 * describeNetworkError turns such a thrown error into the message the
 * CLI should print: the original message plus the underlying network
 * causes with their code and host.
 */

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

function collectNetworkCauses(error, url, causes, seen, depth) {
  if (
    !isObject(error) ||
    depth > MAX_DEPTH ||
    seen.has(error) ||
    causes.length >= MAX_CAUSES
  ) {
    return;
  }
  seen.add(error);
  if (Array.isArray(error.errors) && error.errors.length > 0) {
    for (const child of error.errors) {
      collectNetworkCauses(child, url, causes, seen, depth + 1);
    }
  } else if (isNetworkError(error)) {
    const rendered = renderNetworkCause(error, url);
    if (!causes.includes(rendered)) causes.push(rendered);
  }
  collectNetworkCauses(error.cause, url, causes, seen, depth + 1);
}

/**
 * Message for a login failure. Every underlying network cause is listed
 * with its code and host; an AggregateError's per-address errors are all
 * reported. Errors that carry no network cause — expired codes, platform
 * responses, the 5-minute poll timeout — come back unchanged, and an
 * abort/timeout without a cause gains the host it was connecting to.
 */
export function describeNetworkError(error, url) {
  if (!isObject(error)) return error == null ? '' : String(error);
  const causes = [];
  collectNetworkCauses(error, url, causes, new Set(), 0);
  if (causes.length === 0) {
    if ((error.name === 'TimeoutError' || error.name === 'AbortError') && url) {
      const host = urlHost(url);
      if (host && !String(error.message).includes(host)) {
        return `${error.message} (connecting to ${url})`;
      }
    }
    return error.message;
  }
  if (
    isNetworkError(error) &&
    !(Array.isArray(error.errors) && error.errors.length > 0)
  ) {
    return causes.join('; ');
  }
  return `${error.message} (${causes.join('; ')})`;
}
