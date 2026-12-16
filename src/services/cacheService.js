const ReadMetrics = require('../utils/readMetrics');
const NodeCache = require('node-cache');
const config = require('../config');
const logger = require('../utils/logger');

class CacheService {
  constructor(metrics = new ReadMetrics()) {
    this.metrics = metrics;
    this.storedAt = new Map();
    this.generation = 0;
    this.enabled = config.enableCaching;
    this.cache = new NodeCache({
      useClones: true,
      stdTTL: 300,
      checkperiod: 60,
    });

    this.cache.on('set', key => this.storedAt.set(key, Date.now()));
    // NodeCache also emits del on expiry. Count each removal once.
    this.cache.on('del', key => {
      this.storedAt.delete(key);
      this.metrics.cacheEvent(key, 'evictions');
    });

    if (!this.enabled) {
      logger.info('Caching is disabled');
    }
  }

  recordRead(key, outcome, storedAt = this.storedAt.get(key)) {
    this.metrics.cacheEvent(key, outcome, storedAt);
  }

  get(key) {
    if (!this.enabled) return undefined;
    return this.cache.get(key);
  }

  set(key, value, ttl = undefined) {
    if (!this.enabled) return false;
    return this.cache.set(key, value, ttl);
  }

  keys() {
    return this.enabled ? this.cache.keys() : [];
  }

  del(key) {
    if (!this.enabled) return 0;
    return this.cache.del(key);
  }

  flush() {
    this.generation++;
    for (const key of this.storedAt.keys()) this.metrics.cacheEvent(key, 'evictions');
    this.storedAt.clear();
    this.cache.flushAll();
  }

  close() {
    this.enabled = false;
    this.flush();
    this.cache.close();
  }

  getStats() {
    return { ...this.cache.getStats(), by_method: this.metrics.snapshot() };
  }

  has(key) {
    if (!this.enabled) return false;
    return this.cache.has(key);
  }
}

module.exports = CacheService;
