const fs = require('fs');
const path = require('path');
const logger = require('../utils/logger');

class PersistentCacheService {
  constructor(directory) {
    this.pending = new Map();
    this.dataDir = path.resolve(directory);
    this.channelsDir = path.join(this.dataDir, 'channels');
    this.threadsDir = path.join(this.dataDir, 'threads');
  }

  async initialize() {
    fs.mkdirSync(this.channelsDir, { recursive: true });
    fs.mkdirSync(this.threadsDir, { recursive: true });
    logger.info(`Persistent cache initialized at ${this.dataDir}`);
  }

  close() {
    this.closed = true;
  }

  _component(value) {
    if (this.closed) throw new Error('Slack account changed during cache lookup');
    if (!/^[A-Za-z0-9_-]+(?:\.[0-9]+)?$/.test(value)) throw new Error('Invalid cache identifier');
    return value;
  }

  // Serialize the entire read/fetch/commit per stream, including retries
  // after a failed sync. Other channels and threads can run independently.
  async serialize(channelId, threadTs, load) {
    const key = threadTs ? this._threadPath(channelId, threadTs) : this._channelPath(channelId);
    const previous = this.pending.get(key);
    const work = previous ? previous.then(load, load) : load();
    this.pending.set(key, work);
    try {
      return await work;
    } finally {
      if (this.pending.get(key) === work) this.pending.delete(key);
    }
  }

  // Replace data before advancing metadata. If the metadata write fails,
  // replaying the same delta must not duplicate the already written rows.
  _merge(file, incoming) {
    let contents;
    try {
      contents = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      contents = '';
    }
    const rows = new Map();
    for (const line of contents.split('\n')) {
      if (!line) continue;
      const row = JSON.parse(line);
      rows.set(row.ts, row);
    }
    for (const row of incoming) rows.set(row.ts, row);
    const sorted = [...rows.values()].sort((a, b) => Number(a.ts) - Number(b.ts));
    fs.writeFileSync(file + '.tmp', sorted.map(row => JSON.stringify(row) + '\n').join(''));
    fs.renameSync(file + '.tmp', file);
    return sorted;
  }

  // --- Channel messages ---

  _channelPath(channelId) {
    return path.join(this.channelsDir, `${this._component(channelId)}.jsonl`);
  }

  _channelMetaPath(channelId) {
    return path.join(this.channelsDir, `${this._component(channelId)}.meta.json`);
  }

  readMeta(channelId) {
    const metaPath = this._channelMetaPath(channelId);
    try {
      const raw = fs.readFileSync(metaPath, 'utf8');
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  writeMeta(channelId, meta) {
    const metaPath = this._channelMetaPath(channelId);
    const tmp = metaPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(meta), 'utf8');
    fs.renameSync(tmp, metaPath);
  }

  appendMessages(channelId, slimMessages) {
    if (!slimMessages.length) return;

    const rows = this._merge(this._channelPath(channelId), slimMessages);
    this.writeMeta(channelId, {
      lastTs: rows.at(-1).ts,
      messageCount: rows.length,
      updatedAt: new Date().toISOString(),
    });
    return rows;
  }

  readLastMessages(channelId, count) {
    const filePath = this._channelPath(channelId);
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      const lines = content.trim().split('\n').filter(Boolean);
      const last = lines.slice(-count);
      return last.map(line => JSON.parse(line));
    } catch {
      return [];
    }
  }

  // --- Thread replies ---

  _threadDir(channelId) {
    return path.join(this.threadsDir, this._component(channelId));
  }

  _threadPath(channelId, threadTs) {
    return path.join(this._threadDir(channelId), `${this._component(threadTs)}.jsonl`);
  }

  _threadMetaPath(channelId, threadTs) {
    return path.join(this._threadDir(channelId), `${this._component(threadTs)}.meta.json`);
  }

  readThreadMeta(channelId, threadTs) {
    const metaPath = this._threadMetaPath(channelId, threadTs);
    try {
      const raw = fs.readFileSync(metaPath, 'utf8');
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  writeThreadMeta(channelId, threadTs, meta) {
    const metaPath = this._threadMetaPath(channelId, threadTs);
    const tmp = metaPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(meta), 'utf8');
    fs.renameSync(tmp, metaPath);
  }

  appendThreadReplies(channelId, threadTs, slimReplies) {
    if (!slimReplies.length) return;

    const dir = this._threadDir(channelId);
    fs.mkdirSync(dir, { recursive: true });

    const rows = this._merge(this._threadPath(channelId, threadTs), slimReplies);
    this.writeThreadMeta(channelId, threadTs, {
      lastTs: rows.at(-1).ts,
      replyCount: rows.length,
      updatedAt: new Date().toISOString(),
    });
    return rows;
  }

  readThreadReplies(channelId, threadTs, count) {
    const filePath = this._threadPath(channelId, threadTs);
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      const lines = content.trim().split('\n').filter(Boolean);
      const last = count ? lines.slice(-count) : lines;
      return last.map(line => JSON.parse(line));
    } catch {
      return [];
    }
  }

  removeThreadMessage(channelId, messageTs) {
    // Delta fetches cannot report deletions. Preserve older replies that may
    // no longer fit in a cold fetch, and rewind the cursor for a deleted tail.
    const dir = this._threadDir(channelId);
    if (!fs.existsSync(dir)) return;
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.jsonl')) continue;
      const root = file.slice(0, -6);
      const replies = this.readThreadReplies(channelId, root);
      const remaining = root === messageTs ? [] : replies.filter(reply => reply.ts !== messageTs);
      if (remaining.length === replies.length) continue;
      const target = this._threadPath(channelId, root);
      fs.writeFileSync(target + '.tmp', remaining.map(reply => JSON.stringify(reply) + '\n').join(''));
      fs.renameSync(target + '.tmp', target);
      this.writeThreadMeta(channelId, root, {
        lastTs: remaining.at(-1)?.ts || null,
        replyCount: remaining.length,
        updatedAt: new Date().toISOString(),
      });
    }
  }

  // --- Stats ---

  getStats() {
    const stats = { channels: {}, totalChannels: 0, totalThreadDirs: 0 };

    try {
      const channelFiles = fs.readdirSync(this.channelsDir).filter(f => f.endsWith('.meta.json'));
      stats.totalChannels = channelFiles.length;

      for (const file of channelFiles) {
        const channelId = file.replace('.meta.json', '');
        const meta = this.readMeta(channelId);
        if (meta) {
          stats.channels[channelId] = {
            messageCount: meta.messageCount,
            lastTs: meta.lastTs,
            updatedAt: meta.updatedAt,
          };
        }
      }
    } catch {
      // channels dir may not exist yet
    }

    try {
      const threadDirs = fs.readdirSync(this.threadsDir).filter(f => {
        return fs.statSync(path.join(this.threadsDir, f)).isDirectory();
      });
      stats.totalThreadDirs = threadDirs.length;
    } catch {
      // threads dir may not exist yet
    }

    return stats;
  }
}

module.exports = PersistentCacheService;
