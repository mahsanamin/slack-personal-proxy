const path = require('path');
const config = require('../config');
const configStore = require('./configStore');
const SlackClient = require('../clients/slackClient');
const CacheService = require('./cacheService');
const PaginationService = require('./paginationService');
const WhitelistService = require('./whitelistService');
const ChannelService = require('./channelService');
const ChannelListStore = require('./channelListStore');
const MessageService = require('./messageService');
const UserService = require('./userService');
const SearchService = require('./searchService');
const MentionService = require('./mentionService');
const ActivityService = require('./activityService');
const PersistentCacheService = require('./persistentCacheService');

// Each request keeps one service graph. Never repoint an in-flight read at a
// different Slack client, cache, allowlist or on-disk directory.
class AccountServices {
  constructor() {
    this.current = this._build(new SlackClient());
  }

  _retire() {
    const { slackClient, cacheService, persistentCacheService } = this.current;
    slackClient.ready = false;
    slackClient.client = null;
    cacheService.close();
    if (persistentCacheService) persistentCacheService.close();
  }

  async connect(readCredentials) {
    // Disconnect synchronously, including when decryption or auth fails.
    this._retire();
    const disconnected = this._build(new SlackClient());
    this.current = disconnected;
    const slack = new SlackClient();
    await slack.initialize(readCredentials());
    if (this.current !== disconnected) return false;

    const { teamId, currentUserId } = slack;
    if (![teamId, currentUserId].every(id => typeof id === 'string' && /^[A-Za-z0-9]+$/.test(id))) {
      throw new Error('Slack account unavailable');
    }
    const scope = path.join('accounts', teamId, currentUserId);
    const persistent = config.persistentCache.enabled
      ? new PersistentCacheService(path.join(config.persistentCache.dataDir, scope)) : null;
    if (persistent) await persistent.initialize();

    const next = this._build(slack, path.join(config.dataDir, scope), persistent);
    try {
      await next.whitelistService.initialize();
      await next.whitelistService.reload(configStore.dmAllowlistEntries());
      // A later credential change wins even if its auth completed first.
      if (this.current !== disconnected) return false;
      this._retire();
      this.current = next;
      return true;
    } finally {
      if (this.current !== next) next.cacheService.close();
    }
  }

  _build(slackClient, directory = null, persistentCacheService = null) {
    const cacheService = new CacheService(slackClient.metrics);
    const paginationService = new PaginationService();
    const whitelistService = new WhitelistService(slackClient, paginationService);
    // Build higher-level services
    const channelService = new ChannelService(slackClient, cacheService, paginationService, whitelistService,
      directory && new ChannelListStore(directory),
      directory && new ChannelListStore(directory, 'channel-member-list.json')
    );
    const messageService = new MessageService(slackClient, cacheService, paginationService, whitelistService, persistentCacheService);
    const userService = new UserService(slackClient, cacheService, paginationService);
    const searchService = new SearchService(slackClient, cacheService, messageService, whitelistService);
    const mentionService = new MentionService(slackClient, cacheService, messageService, whitelistService);
    const activityService = new ActivityService(slackClient, cacheService, messageService, whitelistService);

    return {
      slackClient,
      cacheService,
      paginationService,
      whitelistService,
      channelService,
      messageService,
      userService,
      searchService,
      mentionService,
      activityService,
      persistentCacheService,
    };
  }
}

module.exports = AccountServices;
