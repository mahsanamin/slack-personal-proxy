const { createHash } = require('crypto');
const { CACHE_PREFIXES: keys } = require('./constants');

// Only fixed labels leave the account's service graph.
const prefixes = [
  [keys.CHANNEL_LIST, 'conversations.list'],
  [keys.MEMBER_CHANNEL_LIST, 'users.conversations'],
  [keys.CHANNEL_INFO, 'conversations.info'],
  [keys.USER_LIST, 'users.list'],
  [keys.USER_PROFILE, 'users.info'],
  [keys.USER_NAME, 'users.info'],
  [keys.USER_BY_EMAIL, 'users.lookupByEmail'],
  [keys.THREAD, 'conversations.replies'],
  [keys.HEALTH, 'auth.test'],
  ['dash:summary:', 'search.messages'],
  ['reuse:', 'search.messages'],
];

const historyWindowMs = 5000;
const historyCapacity = 256;

class ReadMetrics {
  constructor() {
    this.methods = new Map();
    this.ranges = new Map();
  }

  row(method) {
    if (!this.methods.has(method)) {
      this.methods.set(method, {
        hits: 0, misses: 0, shared_loads: 0, evictions: 0,
        hit_age_ms_total: 0, hit_age_ms_max: 0,
        queued_calls: 0, queue_wait_ms_total: 0, queue_wait_ms_max: 0,
      });
    }
    return this.methods.get(method);
  }

  cacheEvent(key, event, storedAt) {
    if (typeof key !== 'string') return;
    const match = prefixes.find(([prefix]) => key.startsWith(prefix));
    if (!match) return;
    const row = this.row(match[1]);
    row[event]++;
    if (event === 'hits') {
      const age = Math.max(0, Date.now() - storedAt);
      row.hit_age_ms_total += age;
      row.hit_age_ms_max = Math.max(row.hit_age_ms_max, age);
    }
  }

  dispatch(method, wait) {
    const row = this.row(method);
    row.queued_calls++;
    row.queue_wait_ms_total += wait;
    row.queue_wait_ms_max = Math.max(row.queue_wait_ms_max, wait);
  }

  // Simulate a fixed TTL from successful completion. Never store Slack responses.
  historyPage(params, started) {
    const key = createHash('sha256').update(JSON.stringify(params)).digest('hex');
    const row = this.row('conversations.history');
    row.history_pages = (row.history_pages || 0) + 1;
    row.repeat_pages ??= 0;
    const saved = this.ranges.get(key);
    if (saved !== undefined && started >= saved && started - saved < historyWindowMs) {
      row.repeat_pages++;
      return;
    }
    this.ranges.delete(key);
    if (this.ranges.size >= historyCapacity) this.ranges.delete(this.ranges.keys().next().value);
    this.ranges.set(key, performance.now());
  }

  snapshot() {
    return structuredClone(Object.fromEntries(this.methods));
  }
}

module.exports = ReadMetrics;
