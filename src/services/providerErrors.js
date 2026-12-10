const { AppError } = require("../utils/errors");

/**
 * Provider errors that retrying cannot fix: a wrong or revoked key, an account
 * without credits or quota, an unknown model, or a malformed request. They get
 * a plain message naming what to check, keep a 4xx status (so they are not
 * treated as transient), and are marked noRetry so callers stop at once.
 * Returns null for anything else (rate limits, outages, timeouts), which the
 * callers keep retrying.
 */
function classifyProviderError(provider, error, keyVar) {
  if (!error) return null;
  const status = error.status || error.statusCode || 0;
  const raw = String(
    (error.error && error.error.error && error.error.error.message) ||
    (error.error && error.error.message) ||
    error.message ||
    ""
  ).slice(0, 300);

  let message = null;
  let code = status;
  if (/credit balance|insufficient_quota|billing|exceeded your current quota/i.test(raw) || error.code === "insufficient_quota") {
    message = `${provider} says the account has no credits or quota left. Add credits, then try again.`;
    code = 402;
  } else if (status === 401 || status === 403) {
    message = `${provider} rejected the API key (${status}). Check ${keyVar}.`;
  } else if (status === 404) {
    message = `${provider} does not recognise the model or endpoint (404). Check the model setting. ${raw}`.trim();
  } else if (status === 400) {
    message = `${provider} rejected the request (400): ${raw}`;
  }
  if (!message) return null;

  const err = new AppError(message, code, { provider, status });
  err.noRetry = true;
  return err;
}

/**
 * A short, plain reason for a failure that was retried and still failed, so the
 * run's error says what actually happened (rate limit, overload, a dropped
 * connection, no data within the timeout) instead of only "failed after retries".
 */
function describeProviderFailure(error, { timedOut = false, timeoutMs = 0 } = {}) {
  if (timedOut) {
    const seconds = Math.round(timeoutMs / 1000);
    return `no data arrived for ${seconds} second${seconds === 1 ? "" : "s"} (timeout)`;
  }
  if (!error) return "unknown error";
  const status = error.status || error.statusCode || 0;
  const raw = String(
    (error.error && error.error.error && error.error.error.message) ||
    (error.error && error.error.message) ||
    error.message ||
    ""
  ).replace(/\s+/g, " ").trim().slice(0, 200).replace(/[.\s]+$/, "");

  let label = "";
  if (status === 429) label = "rate limited (429)";
  else if (status === 529 || /overloaded/i.test(raw)) label = `the provider is overloaded (${status || 529})`;
  else if (status >= 500) label = `provider error (${status})`;
  else if (/terminated|socket hang up|ECONNRESET|premature close|other side closed|aborted/i.test(raw) || error.code === "ECONNRESET") {
    label = "the connection dropped before the reply finished";
  }

  if (label && raw && !label.includes(raw)) return `${label}: ${raw}`;
  return label || raw || "unknown error";
}

module.exports = { classifyProviderError, describeProviderFailure };
