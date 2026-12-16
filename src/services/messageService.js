const budget = require('../utils/readBudget');
const config = require('../config');
const logger = require('../utils/logger');
const { CACHE_PREFIXES, ERROR_CODES } = require('../utils/constants');
const configStore = require('./configStore');

class MessageService {
  constructor(slackClient, cacheService, paginationService, whitelistService, persistentCacheService = null) {
    this.slack = slackClient;
    this.pendingNames = new Map();
    this.pendingThreads = new Map();
    this.activeReads = new Set();
    this.cache = cacheService;
    this.pagination = paginationService;
    this.whitelist = whitelistService;
    this.persistentCache = persistentCacheService;
  }

  _isPersistentCacheEnabled() {
    return config.persistentCache.enabled && this.persistentCache;
  }

  _slimMessage(msg, userName) {
    return {
      ts: msg.ts,
      user: msg.user || null,
      user_name: userName,
      text: msg.text || '',
      thread_ts: msg.thread_ts || null,
      reply_count: msg.reply_count || 0,
      subtype: msg.subtype || null,
    };
  }

  async _enrichAndSlim(messages) {
    const enriched = await Promise.all(
      messages.map(async (msg) => {
        const userName = await this.getUserName(msg.user);
        return this._slimMessage(msg, userName);
      })
    );
    // Sort oldest-first for JSONL append
    return enriched.sort((a, b) => parseFloat(a.ts) - parseFloat(b.ts));
  }

  async getRecentMessages(channelId, count = 5, includeThreads = true) {
    if (this._isPersistentCacheEnabled()) {
      return this._getRecentMessagesWithPersistentCache(channelId, count, includeThreads);
    }

    return this._getRecentMessagesFromApi(channelId, count, includeThreads);
  }

  // Keep oldest fixed across pages. History arrives newest first, so even
  // one successful page can contain timestamps beyond an unseen gap.
  async _syncPersistent(channelId, threadTs, count, read) {
    const disk = this.persistentCache;
    const meta = threadTs ? disk.readThreadMeta(channelId, threadTs) : disk.readMeta(channelId);
    const oldest = meta?.lastTs || null;
    const messages = new Map();
    const seen = new Set();
    let cursor = null;
    let apiCalls = 0;
    let truncated = false;
    const pageSize = Math.min(200, config.persistentCache.maxFetchOnSync || 200);
    const coldHistory = !threadTs && !oldest;
    do {
      budget.check();
      const limit = coldHistory ? Math.min(pageSize, count - messages.size) : pageSize;
      let request;
      if (threadTs) request = this.slack.getThreadReplies(channelId, threadTs, limit, cursor, oldest);
      else if (coldHistory && !cursor) request = this.slack.getConversationHistory(channelId, limit);
      else request = this.slack.getConversationHistory(channelId, limit, cursor, oldest);
      const page = await budget.wait(request);
      apiCalls++;
      for (const msg of page.messages || []) {
        if (msg.ts !== threadTs && (!oldest || Number(msg.ts) > Number(oldest))) {
          messages.set(msg.ts, msg);
        }
      }
      // A cold history request only needs the requested recent window.
      if (coldHistory && messages.size >= count) break;
      cursor = page.next_cursor;
      if (!cursor) {
        truncated = Boolean(page.has_more);
        break;
      }
      if (seen.has(cursor) || apiCalls >= config.maxPaginationCalls) {
        truncated = true;
        break;
      }
      seen.add(cursor);
    } while (cursor);

    const slim = await this._enrichAndSlim([...messages.values()]);
    budget.check();
    truncated ||= !this._canCache(read);
    let rows;
    if (!truncated && slim.length) {
      rows = threadTs ? disk.appendThreadReplies(channelId, threadTs, slim) : disk.appendMessages(channelId, slim);
    } else {
      rows = threadTs ? disk.readThreadReplies(channelId, threadTs) : disk.readLastMessages(channelId, count);
      if (slim.length) {
        // Include partial progress in this response only.
        const combined = new Map([...rows, ...slim].map(msg => [msg.ts, msg]));
        rows = [...combined.values()].sort((a, b) => Number(a.ts) - Number(b.ts));
      }
    }
    return { rows: threadTs ? rows : rows.slice(-count), apiCalls, truncated, cached: !!oldest && !slim.length };
  }

  async _getRecentMessagesWithPersistentCache(channelId, count, includeThreads) {
    const sync = await this._trackRead(channelId, null, read =>
      this.persistentCache.serialize(channelId, null, () => this._syncPersistent(channelId, null, count, read)));
    let totalApiCalls = sync.apiCalls;
    const cachedMessages = sync.rows;

    // If includeThreads, fetch thread data for messages with replies
    let threadsFetched = 0;
    let totalThreadReplies = 0;

    const result = includeThreads
      ? await Promise.all(cachedMessages.map(async (msg) => {
          if (msg.reply_count > 0) {
            const threadResult = await budget.optional(
              () => this._getThreadRepliesWithPersistentCache(channelId, msg.ts || msg.thread_ts), null);
            if (!threadResult) return { ...msg, is_thread_parent: true, thread_truncated: true };
            threadsFetched++;
            totalThreadReplies += threadResult.replies.length;
            totalApiCalls += threadResult.api_calls;
            return {
              ...msg,
              is_thread_parent: true,
              thread_replies: threadResult.replies,
              thread_truncated: threadResult.truncated || msg.reply_count > threadResult.replies.length,
            };
          }
          return { ...msg, is_thread_parent: false };
        }))
      : cachedMessages.map(msg => ({ ...msg, is_thread_parent: (msg.reply_count || 0) > 0 }));

    return {
      messages: result,
      threads_fetched: threadsFetched,
      total_thread_replies: totalThreadReplies,
      parent_count: result.length,
      api_calls_made: totalApiCalls,
      cached: sync.cached,
      truncated: sync.truncated,
      persistent_cache: true,
    };
  }

  async _trackRead(channelId, threadTs, load) {
    const read = { channelId, threadTs, generation: this.cache.generation };
    this.activeReads.add(read);
    try {
      return await load(read);
    } finally {
      this.activeReads.delete(read);
    }
  }

  _canCache(read) {
    return !read.invalidated && read.generation === this.cache.generation && !budget.partial();
  }

  _invalidateThread(channelId, ts, deleting = false) {
    // chat.delete only identifies the deleted message. Find its parent across
    // all counts before evicting even slices that don't include that reply.
    const prefix = CACHE_PREFIXES.THREAD + channelId + ':';
    const affected = new Set([ts]);
    const entries = [];
    const possibleRoots = new Set();
    for (const key of this.cache.keys()) {
      if (!key.startsWith(prefix)) continue;
      const data = this.cache.get(key);
      if (!data) continue;
      const requested = key.slice(prefix.length).split(':')[0];
      const parent = data.parent || data.parent_message;
      const root = parent?.ts || requested;
      entries.push({ key, requested, root });
      if (requested === ts || (deleting && (parent?.latest_reply === ts ||
          parent?.replies?.some(reply => reply.ts === ts) ||
          data.replies.some(reply => reply.ts === ts)))) {
        affected.add(root);
      } else if (deleting && (data.truncated || parent?.reply_count > data.replies.length) &&
          Number(root) < Number(ts) && (!parent.latest_reply || Number(ts) < Number(parent.latest_reply))) {
        possibleRoots.add(root);
      }
    }
    // A short slice may omit the deleted message. Only fall back to plausible
    // incomplete threads when no variant identifies its parent.
    const unknownParent = deleting && affected.size === 1 && !entries.some(entry => entry.root === ts);
    if (unknownParent) {
      for (const root of possibleRoots) affected.add(root);
    }
    for (const { key, requested, root } of entries) {
      if (affected.has(root)) {
        affected.add(requested);
        if (this.cache.del) this.cache.del(key);
        else this.cache.delete(key);
      }
    }

    // A cold lookup by a reply permalink can resolve to an earlier parent.
    // Until Slack responds, use known roots and timestamp ordering to rule
    // out unrelated reads. A deletion with no known parent can match any.
    const knownRoots = new Map(entries.map(entry => [entry.requested, entry.root]));
    const pendingAffected = requested => {
      if (unknownParent || affected.has(requested)) return true;
      if (knownRoots.has(requested)) return affected.has(knownRoots.get(requested));
      return [...affected].some(root => Number(root) < Number(requested));
    };
    for (const read of this.activeReads) {
      if (read.channelId === channelId && pendingAffected(read.threadTs)) read.invalidated = true;
    }
    // The shared promise can still be settling after the loader finishes.
    const pendingPrefix = `${this.cache.generation}:${prefix}`;
    for (const key of this.pendingThreads.keys()) {
      if (key.startsWith(pendingPrefix) && pendingAffected(key.slice(pendingPrefix.length))) {
        this.pendingThreads.delete(key);
      }
    }
  }

  _getThreadRepliesWithPersistentCache(channelId, threadTs) {
    return this._trackRead(channelId, threadTs, read =>
      this.persistentCache.serialize(channelId, threadTs, async () => {
        const sync = await this._syncPersistent(channelId, threadTs, null, read);
        return { replies: sync.rows, api_calls: sync.apiCalls, truncated: sync.truncated };
      }));
  }

  async _getRecentMessagesFromApi(channelId, count, includeThreads) {
    logger.info(`Fetching ${count} recent messages from ${channelId}, includeThreads=${includeThreads}`);

    // Fetch parent messages
    const history = await this.slack.getConversationHistory(channelId, count);
    const messages = history.messages;
    let totalApiCalls = 1;

    if (!includeThreads) {
      // Still enrich with usernames
      const enriched = await Promise.all(
        messages.map(async (msg) => ({
          ...msg,
          user_name: await this.getUserName(msg.user),
          is_thread_parent: (msg.reply_count || 0) > 0,
        }))
      );

      return {
        messages: enriched,
        threads_fetched: 0,
        total_thread_replies: 0,
        parent_count: messages.length,
        api_calls_made: totalApiCalls,
        cached: false,
      };
    }

    // Fetch threads for messages that have replies
    let threadsFetched = 0;
    let totalThreadReplies = 0;

    const messagesWithThreads = await Promise.all(
      messages.map(async (msg) => {
        const userName = await this.getUserName(msg.user);

        if (msg.reply_count && msg.reply_count > 0) {
          const threadData = await budget.optional(() => this._getCompleteThreadFromApi(channelId, msg.ts, msg), null);
          if (!threadData) return { ...msg, user_name: userName, is_thread_parent: true, thread_truncated: true };
          totalApiCalls += threadData.api_calls_made;

          threadsFetched++;
          totalThreadReplies += threadData.replies.length;

          return {
            ...msg,
            user_name: userName,
            is_thread_parent: true,
            thread_replies: threadData.replies,
            thread_truncated: threadData.truncated || false,
          };
        }

        return {
          ...msg,
          user_name: userName,
          is_thread_parent: false,
        };
      })
    );

    return {
      messages: messagesWithThreads,
      threads_fetched: threadsFetched,
      total_thread_replies: totalThreadReplies,
      parent_count: messages.length,
      api_calls_made: totalApiCalls,
      cached: false,
    };
  }

  async getCompleteThread(channelId, threadTs) {
    if (this._isPersistentCacheEnabled()) {
      return this._getCompleteThreadWithPersistentCache(channelId, threadTs);
    }

    return this._getCompleteThreadFromApi(channelId, threadTs);
  }

  async _getCompleteThreadWithPersistentCache(channelId, threadTs) {
    let totalApiCalls = 0;

    // Always fetch parent from Slack (cheap, 1 call) to get latest state
    const firstBatch = await this.slack.getThreadReplies(channelId, threadTs, 1);
    totalApiCalls++;
    if (!firstBatch.messages || firstBatch.messages.length === 0) {
      const { ERROR_CODES } = require('../utils/constants');
      throw ERROR_CODES.THREAD_NOT_FOUND;
    }
    const parent = firstBatch.messages[0];
    const parentUserName = await this.getUserName(parent.user);

    // Delta-fetch replies
    const threadResult = await this._getThreadRepliesWithPersistentCache(channelId, parent.ts || threadTs);
    totalApiCalls += threadResult.api_calls;

    const replies = threadResult.replies;

    return {
      parent: { ...this._slimMessage(parent, parentUserName), is_thread_parent: true },
      replies,
      reply_count: replies.length,
      participants: [...new Set([parent.user, ...replies.map(r => r.user)].filter(Boolean))],
      truncated: threadResult.truncated || parent.reply_count > replies.length,
      api_calls_made: totalApiCalls,
      cached: false,
      persistent_cache: true,
    };
  }

  async _getCompleteThreadFromApi(channelId, threadTs, historyParent = null) {
    const cacheKey = CACHE_PREFIXES.THREAD + `${channelId}:${threadTs}`;
    const cached = this.cache.get(cacheKey);
    // Fresh channel history can reveal new or deleted replies before the TTL expires.
    if (cached?.parent && (!historyParent ||
        (historyParent.reply_count === cached.parent.reply_count &&
         historyParent.latest_reply === cached.parent.latest_reply))) {
      this.cache.recordRead?.(cacheKey, 'hits');
      return { ...cached, cached: true, api_calls_made: 0 };
    }

    const generation = this.cache.generation;
    const key = `${generation}:${cacheKey}`;
    const reused = this.pendingThreads.has(key);
    this.cache.recordRead?.(cacheKey, reused ? 'shared_loads' : 'misses');
    const data = await budget.shared(this.pendingThreads, key, () =>
      this._trackRead(channelId, threadTs, read => this._loadThread(channelId, threadTs, cacheKey, read)));
    return reused ? { ...structuredClone(data), api_calls_made: 0 } : data;
  }

  async _loadThread(channelId, threadTs, cacheKey, read) {
    logger.info(`Fetching complete thread ${threadTs}`);
    // The first replies page already contains the parent.
    const result = await this.pagination.fetchAllReplies(this.slack, channelId, threadTs, 10);
    const parent = result.parent;
    if (!parent) throw ERROR_CODES.THREAD_NOT_FOUND;

    // Enrich with usernames
    const enrichedReplies = await Promise.all(
      result.items.map(async (reply) => ({
        ...reply,
        user_name: await this.getUserName(reply.user),
      }))
    );

    const threadData = {
      parent: {
        ...parent,
        user_name: await this.getUserName(parent.user),
      },
      replies: enrichedReplies,
      reply_count: enrichedReplies.length,
      participants: [...new Set([parent.user, ...enrichedReplies.map(r => r.user)].filter(Boolean))],
      truncated: result.truncated,
      ...(budget.partial() && { partial: true }),
      api_calls_made: result.api_calls,
    };

    if (this._canCache(read)) {
      this.cache.set(cacheKey, threadData, config.cache.threadTtl);
    }

    return { ...threadData, cached: false };
  }

  async getThreadReplies(channelId, threadTs, count = 50, oldest = null) {
    logger.info(`Fetching thread replies ${threadTs} in ${channelId} (count=${count}, oldest=${oldest || 'none'})`);

    const cacheKey = oldest
      ? null // Don't cache filtered requests
      : CACHE_PREFIXES.THREAD + `${channelId}:${threadTs}:replies:${count}`;

    if (cacheKey) {
      const cached = this.cache.get(cacheKey);
      this.cache.recordRead?.(cacheKey, cached ? 'hits' : 'misses');
      if (cached) {
        logger.info(`Using cached thread replies ${threadTs}`);
        return { ...cached, cached: true };
      }
    }

    return this._trackRead(channelId, threadTs, read =>
      this._loadReplies(channelId, threadTs, count, oldest, cacheKey, read));
  }

  async _loadReplies(channelId, threadTs, count, oldest, cacheKey, read) {
    let allMessages = [];
    let cursor = null;
    let apiCalls = 0;
    // Request count + 1 because Slack always includes the parent as the first message
    const perPage = Math.min(count + 1, 200);

    do {
      budget.check();
      const batch = await this.slack.getThreadReplies(channelId, threadTs, perPage, cursor, oldest);
      apiCalls++;
      allMessages = allMessages.concat(batch.messages || []);

      if (!batch.has_more || allMessages.length >= count + 1) {
        break;
      }
      cursor = batch.next_cursor;
    } while (cursor);

    if (allMessages.length === 0) {
      throw { ...ERROR_CODES.THREAD_NOT_FOUND };
    }

    // First message is the parent
    const parentRaw = allMessages[0];
    const repliesRaw = allMessages.slice(1, count + 1);

    const parentUserName = await this.getUserName(parentRaw.user);
    const enrichedReplies = await Promise.all(
      repliesRaw.map(async (reply) => ({
        ...reply,
        user_name: await this.getUserName(reply.user),
      }))
    );

    const result = {
      channel_id: channelId,
      thread_ts: threadTs,
      parent_message: {
        ...parentRaw,
        user_name: parentUserName,
      },
      replies: enrichedReplies,
      reply_count: enrichedReplies.length,
      api_calls_made: apiCalls,
    };

    if (cacheKey && this._canCache(read)) {
      this.cache.set(cacheKey, result, config.cache.threadTtl);
    }

    return { ...result, cached: false };
  }

  async getMessageHistory(channelId, count = 100, oldest = null, latest = null) {
    logger.info(`Fetching message history from ${channelId} (count=${count}, oldest=${oldest || 'none'}, latest=${latest || 'none'})`);

    let allMessages = [];
    let cursor = null;
    let apiCalls = 0;
    let hasMore = false;

    do {
      budget.check();
      const batch = await this.slack.getConversationHistory(channelId, Math.min(count - allMessages.length, 200), cursor, oldest, latest);
      apiCalls++;
      allMessages = allMessages.concat(batch.messages || []);

      if (!batch.has_more || allMessages.length >= count) {
        hasMore = batch.has_more || false;
        break;
      }
      cursor = batch.next_cursor;
    } while (cursor);

    allMessages = allMessages.slice(0, count);

    const enriched = await Promise.all(
      allMessages.map(async (msg) => ({
        ...msg,
        user_name: await this.getUserName(msg.user),
      }))
    );

    return {
      messages: enriched,
      has_more: hasMore,
      api_calls_made: apiCalls,
    };
  }

  async deleteMessage(channelId, messageTs) {
    if (!config.enableWriteOps) {
      throw { ...ERROR_CODES.WRITE_OPS_DISABLED };
    }

    const isDm = channelId.startsWith('D');
    if (isDm) {
      const userId = await this.whitelist.resolveUserIdFromDmChannel(channelId);
      if (!userId) {
        throw { ...ERROR_CODES.USER_NOT_FOUND, details: { channel: channelId } };
      }
      const dmCheck = this.whitelist.canSendDmToUser(userId);
      if (!dmCheck.allowed) {
        throw dmCheck.error;
      }
    } else {
      const writeCheck = this.whitelist.canWriteChannel(channelId);
      if (!writeCheck.allowed) {
        throw writeCheck.error;
      }
    }

    logger.info(`Deleting message ${messageTs} from ${channelId}`);
    const result = await this.slack.deleteMessage(channelId, messageTs);
    if (result.ok) {
      this._invalidateThread(channelId, messageTs, true);
      try {
        this.persistentCache?.removeThreadMessage(channelId, messageTs);
      } catch (error) {
        // Slack already deleted the message. Do not invite a retry of the write.
        logger.warn('Could not update saved thread after deletion', { code: error.code });
      }
    }
    return result;
  }

  async _postMessage(channelId, text, threadTs) {
    const result = await this.slack.postMessage(channelId, text, threadTs);
    const root = result.message?.thread_ts || threadTs;
    if (result.ok && root) this._invalidateThread(channelId, root);
    return { ok: result.ok, channel: result.channel, ts: result.ts, message: result.message };
  }

  async sendMessage(channelId, text, threadTs = null, apiKeyId = null) {
    const isDm = channelId.startsWith('D');
    if (isDm) {
      const userId = await this.whitelist.resolveUserIdFromDmChannel(channelId);
      if (!userId) {
        const err = { ...ERROR_CODES.USER_NOT_FOUND, details: { channel: channelId } };
        throw err;
      }
      const dmCheck = this.whitelist.canSendDmToUser(userId);
      if (!dmCheck.allowed && !configStore.hasTemporaryDmGrant(apiKeyId, userId)) {
        throw dmCheck.error;
      }
    } else {
      const writeCheck = this.whitelist.canWriteChannel(channelId);
      if (!writeCheck.allowed) {
        throw writeCheck.error;
      }
    }

    logger.info(`Sending message to ${channelId}${threadTs ? ` (thread: ${threadTs})` : ''}`);

    return this._postMessage(channelId, text, threadTs);
  }

  async sendDirectMessage(target, text, threadTs = null, apiKeyId = null) {
    const normalized = String(target || '').trim().replace(/^@/, '');
    const userId = await this.whitelist.resolveUserTarget(normalized);
    if (!userId) {
      throw { ...ERROR_CODES.USER_NOT_FOUND, details: { user: target } };
    }

    const dmCheck = this.whitelist.canSendDmToUser(userId);
    if (!dmCheck.allowed && !configStore.hasTemporaryDmGrant(apiKeyId, userId)) {
      throw dmCheck.error;
    }

    const channel = await this.slack.openDmChannel(userId);
    if (!channel || !channel.id) {
      throw { ...ERROR_CODES.USER_NOT_FOUND, details: { user: target } };
    }
    logger.info(`Sending direct message to ${normalized} (${channel.id})`);
    return this._postMessage(channel.id, text, threadTs);
  }

  async sendApprovedDirectMessage(userId, text, threadTs = null) {
    if (!config.enableWriteOps) {
      throw { ...ERROR_CODES.WRITE_OPS_DISABLED };
    }
    const channel = await this.slack.openDmChannel(userId);
    if (!channel || !channel.id) {
      throw { ...ERROR_CODES.USER_NOT_FOUND, details: { user: userId } };
    }
    logger.info(`Sending owner-approved direct message to ${userId} (${channel.id})`);
    return this._postMessage(channel.id, text, threadTs);
  }

  async getUserName(userId) {
    if (!userId) return 'Unknown';

    const cacheKey = CACHE_PREFIXES.USER_NAME + userId;
    const cached = this.cache.get(cacheKey);
    if (cached) {
      this.cache.recordRead?.(cacheKey, 'hits');
      return cached;
    }

    // Parallel replies often have the same author. Share the lookup until the
    // cache fills so duplicate calls don't block the users.info queue.
    const generation = this.cache.generation;
    const key = `${generation}:${userId}`;
    return budget.optional(() => {
      this.cache.recordRead?.(cacheKey, this.pendingNames.has(key) ? 'shared_loads' : 'misses');
      return budget.shared(this.pendingNames, key, () => this._fetchUserName(userId, cacheKey, generation));
    }, userId);
  }

  async _fetchUserName(userId, cacheKey, generation) {
    try {
      const user = await this.slack.getUserInfo(userId);
      const name = user.profile?.display_name || user.name || 'Unknown';
      if (generation === this.cache.generation) this.cache.set(cacheKey, name, config.cache.userTtl);
      return name;
    } catch (err) {
      if (err.code === 'READ_TIMEOUT') throw err;
      logger.error(`Failed to get user ${userId}: ${err.message}`);
      return 'Unknown';
    }
  }
}

module.exports = MessageService;
