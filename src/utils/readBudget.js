const { AsyncLocalStorage } = require('node:async_hooks');
const { setMaxListeners } = require('node:events');
const config = require('../config');

const storage = new AsyncLocalStorage();
const current = () => storage.getStore();
const deadline = () => current()?.end ?? Infinity;
const optionalDeadline = () => current()?.optionalEnd ?? deadline() - 500;
const partial = () => Boolean(current()?.partial);
function markPartial() {
  if (current()) current().partial = true;
}

function timeout() {
  return Object.assign(new Error('Slack read exceeded the time budget. Please retry.'), {
    status: 503, code: 'READ_TIMEOUT', details: { retryable: true },
  });
}

function check() {
  if (current()?.signal.aborted || performance.now() >= deadline()) throw timeout();
}

function run(fn, controller = new AbortController(), ms = config.requestBudgetMs) {
  // A page can fan out to hundreds of independently detachable profile readers.
  setMaxListeners(0, controller.signal);
  return storage.run({ signal: controller.signal, end: performance.now() + ms }, fn);
}

// Bound the reader, leaving the method queue serialized until the actual call settles.
function wait(work) {
  const scope = current();
  if (!scope) return work;
  return new Promise((resolve, reject) => {
    const stop = () => {
      cleanup();
      reject(timeout());
    };
    let timer;
    function schedule() {
      const remaining = scope.end - performance.now();
      if (remaining <= 0) return stop();
      // A later reader may have extended the shared load's deadline.
      if (Number.isFinite(remaining)) timer = setTimeout(schedule, Math.ceil(remaining));
    }
    function cleanup() {
      clearTimeout(timer);
      scope.signal.removeEventListener('abort', stop);
    }
    scope.signal.addEventListener('abort', stop);
    Promise.resolve(work).then(resolve, reject).finally(cleanup);
    if (scope.signal.aborted) stop();
    else schedule();
  });
}

// Leave time to assemble and serialize the base response. Nested enrichment uses
// the same cutoff, so a large result never gets a new allowance per item.
async function optional(fn, fallback) {
  const scope = current();
  try {
    if (!scope) return await fn();
    const end = optionalDeadline();
    return await storage.run({ ...scope, end, optionalEnd: end }, async () => {
      check();
      const value = await wait(fn());
      if (partial()) scope.partial = true;
      return value;
    });
  } catch (err) {
    if (err.code !== 'READ_TIMEOUT' || scope?.signal.aborted) throw err;
    markPartial();
    if (arguments.length < 2) throw err;
    return fallback;
  }
}

// Each waiter owns its deadline and disconnect signal. Only the last departure
// cancels a shared load, including any pages it has queued but hasn't started.
async function shared(map, key, load) {
  check();
  let entry = map.get(key);
  if (!entry) {
    const controller = new AbortController();
    entry = { controller, readers: 0, end: deadline() };
    map.set(key, entry);
    const compute = async () => {
      const value = await load();
      entry.partial = partial();
      return value;
    };
    setMaxListeners(0, controller.signal);
    const scope = { signal: controller.signal, get end() { return entry.end; } };
    const work = current() ? storage.run(scope, compute) : compute();
    entry.work = work.finally(() => {
      if (map.get(key) === entry) map.delete(key);
    });
  }
  entry.end = Math.max(entry.end, deadline());
  entry.readers++;
  try {
    const value = await wait(entry.work);
    if (entry.partial) markPartial();
    return value;
  } finally {
    if (--entry.readers === 0 && map.get(key) === entry) {
      map.delete(key);
      entry.controller.abort();
    }
  }
}

module.exports = {
  run, wait, check, deadline, optionalDeadline, optional, shared, partial, timeout,
  background: fn => storage.exit(fn),
};
