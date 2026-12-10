const { AppError } = require("../utils/errors");

/**
 * Raised when a discussion is cancelled while a model call is waiting or
 * streaming. It is never retried and never counted as a provider failure.
 */
class RunCancelledError extends AppError {
  constructor() {
    super("The discussion was cancelled.", 499);
    this.name = "RunCancelledError";
    this.cancelled = true;
    this.noRetry = true;
  }
}

function throwIfCancelled(signal) {
  if (signal && signal.aborted) throw new RunCancelledError();
}

/**
 * Ties one request's AbortController to the run's cancel signal, so cancelling
 * the run stops the request in flight. Returns a function that removes the tie.
 */
function linkCancel(signal, controller) {
  if (!signal) return () => {};
  if (signal.aborted) {
    controller.abort();
    return () => {};
  }
  const onAbort = () => controller.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

/**
 * A timeout that aborts the request when nothing has arrived for `ms`.
 * For a plain call that is the whole call. A streamed call calls touch() on
 * every piece of data, so a long reply that keeps arriving is not cut off.
 */
function createIdleTimeout(controller, ms) {
  const state = { timedOut: false };
  const fire = () => {
    state.timedOut = true;
    controller.abort();
  };
  let timer = setTimeout(fire, ms);
  return {
    get timedOut() { return state.timedOut; },
    touch() {
      if (state.timedOut) return;
      clearTimeout(timer);
      timer = setTimeout(fire, ms);
    },
    clear() {
      clearTimeout(timer);
    }
  };
}

/** A pause that ends early when the run is cancelled. */
function sleepUnlessCancelled(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (signal) signal.addEventListener("abort", done, { once: true });
  });
}

module.exports = { RunCancelledError, throwIfCancelled, linkCancel, createIdleTimeout, sleepUnlessCancelled };
