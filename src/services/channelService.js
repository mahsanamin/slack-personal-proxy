const budget = require('../utils/readBudget');
const config = require('../config');
const logger = require('../utils/logger');
const { CACHE_PREFIXES } = require('../utils/constants');
const { isScoped, canRead } = require('./keyAccess');

const STALE_WINDOW_MS = 24 * 60 * 60 * 1000;

class ChannelService {
  constructor(slackClient, cacheService, paginationService, whitelistService, listStore = null, memberStore = null) {
    this.slack = slackClient;
    this.cache = cacheService;
    this.pagination = paginationService;
    this.whitelist = whitelistService;
    // Optional disk copies of the two lists.
    this.listStore = listStore;
    this.memberStore = memberStore;
  }

  // Disk survives restarts. A running crawl also belongs to one WebClient,
  // since credentials can be replaced between pages.
  _context() {
    const { teamId, currentUserId, client, ready } = this.slack;
    if (!teamId || !currentUserId || ready === false) throw new Error('Slack account unavailable');
    const account = teamId + ':' + currentUserId;
    if (this._account !== account || this._client !== client) {
      this._account = account;
      this._client = client;
      const loads = new Map();
      this._inflight = {
        loads,
        get all() { return loads.get('all')?.work; },
        get member() { return loads.get('member')?.work; },
      };
    }
    return this._inflight;
  }

  _checkContext(context) {
    if (context !== this._context()) throw new Error('Slack account changed during channel lookup');
  }

  // The cache holds the full channel list for everyone. Key scope is applied after it
  // is read, so the cache never stores anything per key.
  // refresh: true skips the saved list and asks Slack again.
  async listChannels(access, { refresh = false } = {}) {
    const context = this._context();
    const data = await this._loadChannelList({ refresh });
    this._checkContext(context);
    if (!isScoped(access)) return data;

    const channels = data.channels.filter((ch) => canRead(access, ch.id));
    const scoped = { ...data, channels };
    await this._addScopedGroupDms(access, scoped);
    this._checkContext(context);
    return { ...scoped, total_count: channels.length };
  }

  // Group DMs are not in the workspace list. When a key was given one, add it from the
  // list of conversations the account is in, so the key can see what it has access to.
  async _addScopedGroupDms(access, data) {
    const { channels } = data;
    if (!access || !access.readable) return;
    const found = new Set(channels.map((ch) => ch.id));
    if (![...access.readable].some((id) => !found.has(id))) return;
    try {
      if (data.stale && !this._saved(CACHE_PREFIXES.MEMBER_CHANNEL_LIST, this.memberStore)) {
        // A cold member lookup should not block a usable workspace snapshot.
        budget.background(() => this.listMemberChannels()).catch(err => logger.warn(`Member lookup failed: ${err.message}`));
        data.incomplete = true;
        return;
      }
      const members = await this.listMemberChannels();
      data.fetched_at = Math.min(data.fetched_at, members.fetched_at);
      if (members.stale) data.stale = true;
      if (members.truncated) data.truncated = true;
      for (const ch of members.channels) {
        if (ch.is_group_dm && canRead(access, ch.id) && !found.has(ch.id)) channels.push(ch);
      }
    } catch (err) {
      data.incomplete = true;
      logger.warn(`Could not add group DMs to a scoped channel list: ${err.message}`);
    }
  }

  // Only the channels the Slack account belongs to. Slack answers this quickly (a few
  // calls), unlike the full workspace list, so the dashboard picker starts from it.
  async listMemberChannels({ refresh = false } = {}) {
    return this._cachedList({
      slot: 'member',
      cacheKey: CACHE_PREFIXES.MEMBER_CHANNEL_LIST,
      store: this.memberStore,
      refresh,
      fetchItems: () => this.pagination.fetchMemberChannels(this.slack),
      label: 'your channels',
    });
  }

  _saved(cacheKey, store) {
    const cached = this.cache.get(cacheKey);
    const entry = cached?.account === this._account ? cached : store && store.read();
    if (!entry || entry.account !== this._account || !Array.isArray(entry.data?.channels)) return null;
    const age = Date.now() - entry.fetched_at;
    const ttl = config.cache.channelListTtl * 1000;
    if (!Number.isFinite(entry.fetched_at) || age < 0 || age >= ttl + STALE_WINDOW_MS) return null;
    if (entry !== cached) {
      this.cache.set(cacheKey, entry, Math.ceil((ttl + STALE_WINDOW_MS - age) / 1000));
    }
    return { ...entry.data, fetched_at: entry.fetched_at, cached: true, stale: age >= ttl };
  }

  peekChannelList() {
    this._context();
    const saved = this._saved(CACHE_PREFIXES.CHANNEL_LIST, this.listStore);
    return saved && { ...saved, fresh: !saved.stale };
  }

  isFullListLoading() {
    return Boolean(this._context().all);
  }

  // Builds the full workspace list in the background without making anyone wait.
  // Does nothing when a fresh list is saved or a crawl is already running. force asks
  // for a rebuild anyway, but only if the saved list is over an hour old.
  warmChannelList({ force = false } = {}) {
    const current = this.peekChannelList();
    const old = current && Date.now() - current.fetched_at > 3600 * 1000;
    const needed = !current || !current.fresh || (force && old);
    if (!needed || this._inflight.all) return;
    budget.background(() => this._loadChannelList({ refresh: Boolean(current) })).catch((err) => {
      logger.warn(`Background channel list build failed: ${err.message}`);
    });
  }

  _loadChannelList({ refresh = false } = {}) {
    return this._cachedList({
      slot: 'all',
      cacheKey: CACHE_PREFIXES.CHANNEL_LIST,
      store: this.listStore,
      refresh,
      fetchItems: () => this.pagination.fetchAllChannels(this.slack),
      label: 'all channels',
    });
  }

  async _cachedList({ slot, cacheKey, store, refresh, fetchItems, label }) {
    const context = this._context();
    const saved = !refresh && this._saved(cacheKey, store);
    if (saved) this.cache.recordRead?.(cacheKey, 'hits', saved.fetched_at);
    else this.cache.recordRead?.(cacheKey, context.loads.has(slot) ? 'shared_loads' : 'misses');
    if (saved && !saved.stale) return saved;

    const read = () => budget.shared(context.loads, slot,
      () => this._fetchList({ context, cacheKey, store, fetchItems, label }));
    if (!saved) return read();

    // A stale snapshot returns immediately. Its refresh has a background owner.
    if (!context[slot]) {
      budget.background(read).catch(err => logger.warn(`Background refresh of ${label} failed: ${err.message}`));
    }
    return saved;
  }

  async _fetchList({ context, cacheKey, store, fetchItems, label }) {
    logger.info(`Fetching ${label} (paginated)`);
    try {
      const result = await fetchItems();

      const channels = result.items.map(ch => ({
        id: ch.id,
        name: ch.name,
        // Group DMs only come from the member list. Flagged so the picker can label them.
        ...(ch.is_mpim ? { is_group_dm: true } : {}),
        is_private: ch.is_private || false,
        is_archived: ch.is_archived || false,
        member_count: ch.num_members || 0,
        purpose: ch.purpose || { value: '', creator: '' },
        topic: ch.topic || { value: '', creator: '' },
      }));

      const data = {
        channels,
        total_count: channels.length,
        // True when the workspace has more channels than the directory page cap allows.
        truncated: Boolean(result.truncated),
        api_calls_made: result.api_calls,
        fetched_at: Date.now(),
      };

      this._checkContext(context);
      const entry = { account: this._account, fetched_at: data.fetched_at, data };
      this.cache.set(cacheKey, entry, config.cache.channelListTtl + STALE_WINDOW_MS / 1000);
      if (store) store.write(entry);

      return { ...data, cached: false };
    } catch (err) {
      this._checkContext(context);
      const saved = this._saved(cacheKey, store);
      if (saved) {
        logger.warn(`Refreshing ${label} failed (${err.message}); serving the saved list from ${new Date(saved.fetched_at).toISOString()}`);
        return { ...saved, stale: true };
      }
      throw err;
    }
  }

  async getChannelInfo(channelId) {
    const cacheKey = CACHE_PREFIXES.CHANNEL_INFO + channelId;
    const cached = this.cache.get(cacheKey);
    this.cache.recordRead?.(cacheKey, cached ? 'hits' : 'misses');
    if (cached) {
      return { ...cached, cached: true };
    }

    logger.info(`Fetching channel info for ${channelId}`);
    const channel = await this.slack.getChannelInfo(channelId);

    const data = {
      id: channel.id,
      name: channel.name,
      created: channel.created,
      creator: channel.creator,
      is_private: channel.is_private || false,
      is_archived: channel.is_archived || false,
      is_general: channel.is_general || false,
      member_count: channel.num_members || 0,
      purpose: channel.purpose || {},
      topic: channel.topic || {},
    };

    this.cache.set(cacheKey, data, config.cache.channelTtl);

    return { ...data, cached: false };
  }
}

module.exports = ChannelService;
