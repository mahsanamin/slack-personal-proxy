const budget = require('../utils/readBudget');
const config = require('../config');
const logger = require('../utils/logger');

const MEMBER_CONVERSATION_TYPES = 'public_channel,private_channel,mpim';

class PaginationService {
  /**
   * Generic paginated fetch
   * @param {Function} apiFn - async ({ cursor }) => { items/messages/users/channels, next_cursor }
   * @param {number} maxCalls - safety limit
   * @returns {{ items: Array, truncated: boolean, api_calls: number, total_count: number }}
   */
  async fetchAll(apiFn, maxCalls = null) {
    const limit = maxCalls || config.maxPaginationCalls;
    const allItems = [];
    let cursor = null;
    let callCount = 0;
    let truncated = false;

    do {
      if (callCount >= limit) {
        logger.warn(`Pagination limit reached (${limit} calls). Results may be incomplete.`);
        truncated = true;
        break;
      }

      budget.check();
      callCount++;
      const response = await budget.wait(apiFn({ cursor }));

      const items =
        response.items || response.messages || response.users || response.channels || [];
      allItems.push(...items);

      cursor = response.next_cursor || null;
      if (cursor === '') cursor = null;
    } while (cursor);

    return {
      items: allItems,
      truncated,
      api_calls: callCount,
      total_count: allItems.length,
    };
  }

  async fetchAllChannels(slackClient, maxCalls = null) {
    const apiFn = async ({ cursor }) => slackClient.listChannels(cursor);
    return this.fetchAll(apiFn, maxCalls || config.maxDirectoryPaginationCalls);
  }

  // Conversations the Slack account belongs to: channels plus group DMs (mpim). A
  // handful of calls, not a workspace crawl. One-to-one DMs are left out.
  async fetchMemberChannels(slackClient, maxCalls = null) {
    const apiFn = async ({ cursor }) => slackClient.listMemberChannels(cursor, MEMBER_CONVERSATION_TYPES);
    return this.fetchAll(apiFn, maxCalls || config.maxDirectoryPaginationCalls);
  }

  async fetchAllUsers(slackClient, maxCalls = null) {
    const apiFn = async ({ cursor }) => slackClient.listUsers(cursor);
    maxCalls = maxCalls || config.maxDirectoryPaginationCalls;
    return this.fetchAll(apiFn, maxCalls);
  }

  /**
   * Fetch all thread replies, removing the duplicated parent message
   */
  async fetchAllReplies(slackClient, channelId, threadTs, maxCalls = null) {
    const apiFn = async ({ cursor }) =>
      slackClient.getThreadReplies(channelId, threadTs, 100, cursor);

    const result = await this.fetchAll(apiFn, maxCalls);

    // Slack includes the parent as the first message in replies - remove it
    // A permalink can identify a reply while Slack returns its parent first.
    if (result.items.length > 0) {
      result.parent = result.items[0];
      result.items = result.items.slice(1);
      result.total_count = result.items.length;
    }

    return result;
  }
}

module.exports = PaginationService;
