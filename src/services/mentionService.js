const budget = require('../utils/readBudget');
const config = require('../config');
const logger = require('../utils/logger');
const { isScoped, filterMatches } = require('./keyAccess');

class MentionService {
  constructor(slackClient, cacheService, messageService, whitelistService) {
    this.slack = slackClient;
    this.cache = cacheService;
    this.messageService = messageService;
    this.whitelist = whitelistService;
  }

  async getAllMentions(count = 20, includeThreads = true, access) {
    const userId = this.slack.currentUserId;
    const query = `<@${userId}>`;

    logger.info(`Fetching mentions for ${userId} (count=${count}, threads=${includeThreads})`);

    const deadline = Math.min(budget.optionalDeadline(), performance.now() + config.requestBudgetMs);
    let partial = false;

    const scoped = isScoped(access);
    const searchResult = await this.slack.searchMessages(query, scoped ? 100 : count, 1, 'timestamp', 'desc');
    const visible = filterMatches(access, searchResult.messages).slice(0, count);
    let apiCalls = 1;

    // Enrich with thread metadata that search API doesn't provide
    const enrichResult = await this.slack.enrichSearchMatches(visible);
    apiCalls += enrichResult.apiCalls;

    const mentions = [];
    const channelCounts = {};

    for (const match of enrichResult.matches) {
      const channelId = match.channel?.id;
      const isThreadReply = !!(match.thread_ts && match.thread_ts !== match.ts);
      const channelName = match.channel?.name || 'unknown';

      channelCounts[channelName] = (channelCounts[channelName] || 0) + 1;

      const mention = {
        message_ts: match.ts,
        channel_id: channelId,
        channel_name: channelName,
        text: match.text,
        user_id: match.user || match.username,
        user_name: match.username || '',
        is_thread_reply: isThreadReply,
        thread_ts: isThreadReply ? match.thread_ts : null,
        permalink: match.permalink || null,
        created_at: match.ts ? new Date(parseFloat(match.ts) * 1000).toISOString() : null,
      };

      if (includeThreads && isThreadReply && channelId && match.thread_ts && performance.now() >= deadline) {
        // Out of time: keep the mention, skip its thread.
        partial = true;
      } else if (includeThreads && isThreadReply && channelId && match.thread_ts) {
        try {
          const threadData = await budget.optional(() => this.messageService.getCompleteThread(channelId, match.thread_ts));
          apiCalls += threadData.api_calls_made || 0;

          const replyIndex = threadData.replies?.findIndex(r => r.ts === match.ts);
          mention.thread_context = {
            parent_message: threadData.parent?.text || '',
            reply_count: threadData.reply_count || 0,
            mention_at_reply_number: replyIndex >= 0 ? replyIndex + 1 : 0,
          };
          mention.complete_thread = {
            parent: threadData.parent,
            replies: threadData.replies,
          };
        } catch (err) {
          logger.warn(`Failed to fetch thread for mention ${match.thread_ts}: ${err.message}`);
        }
      }

      mentions.push(mention);
    }

    return {
      mentions,
      grouped_by_channel: channelCounts,
      total_mentions: scoped ? visible.length : searchResult.total,
      api_calls_made: apiCalls,
      partial: partial || budget.partial(),
    };
  }

  async getMentionThreads(count = 20, access) {
    const userId = this.slack.currentUserId;
    const query = `<@${userId}>`;

    logger.info(`Fetching mention threads for ${userId} (count=${count})`);

    const deadline = Math.min(budget.optionalDeadline(), performance.now() + config.requestBudgetMs);
    let partial = false;

    const scoped = isScoped(access);
    const searchResult = await this.slack.searchMessages(query, scoped ? 100 : count, 1, 'timestamp', 'desc');
    const visible = filterMatches(access, searchResult.messages).slice(0, count);
    let apiCalls = 1;

    // Enrich with thread metadata that search API doesn't provide
    const enrichResult = await this.slack.enrichSearchMatches(visible);
    apiCalls += enrichResult.apiCalls;

    const seenThreads = new Map();

    for (const match of enrichResult.matches) {
      const channelId = match.channel?.id;
      const threadTs = match.thread_ts || match.ts;
      const threadKey = `${channelId}:${threadTs}`;

      if (!seenThreads.has(threadKey)) {
        seenThreads.set(threadKey, {
          thread_ts: threadTs,
          channel_id: channelId,
          channel_name: match.channel?.name || 'unknown',
          your_mentions: [],
        });
      }

      seenThreads.get(threadKey).your_mentions.push({
        ts: match.ts,
        text: match.text,
        user_id: match.user || match.username,
        user_name: match.username || '',
      });
    }

    const threads = [];
    for (const [, thread] of seenThreads) {
      if (performance.now() >= deadline) { partial = true; break; }
      try {
        const threadData = await budget.optional(() => this.messageService.getCompleteThread(
          thread.channel_id, thread.thread_ts
        ));
        apiCalls += threadData.api_calls_made || 0;

        // Find reply numbers for each mention
        thread.your_mentions = thread.your_mentions.map(m => {
          const idx = threadData.replies?.findIndex(r => r.ts === m.ts);
          return { ...m, reply_number: idx >= 0 ? idx + 1 : 0 };
        });

        const participants = threadData.participants || [];
        threads.push({
          ...thread,
          parent_message: threadData.parent ? {
            ts: threadData.parent.ts,
            user_id: threadData.parent.user,
            user_name: threadData.parent.user_name || '',
            text: threadData.parent.text,
          } : null,
          complete_thread: {
            parent: threadData.parent,
            replies: threadData.replies,
          },
          thread_stats: {
            total_replies: threadData.reply_count || 0,
            participants,
            last_reply_ts: threadData.replies?.length
              ? threadData.replies[threadData.replies.length - 1].ts : null,
            you_participated: participants.includes(userId),
          },
        });
      } catch (err) {
        logger.warn(`Failed to fetch thread ${thread.thread_ts}: ${err.message}`);
      }
    }

    return {
      threads,
      total_threads: threads.length,
      api_calls_made: apiCalls,
      partial: partial || budget.partial(),
    };
  }

  async getMentionsByChannel(channelId, count = 20, includeThreads = true) {
    const userId = this.slack.currentUserId;

    // Resolve channel name for Slack's in: search modifier (requires name, not ID)
    let channelName = this.whitelist.channelIdToName.get(channelId);
    if (!channelName) {
      const info = await this.slack.getChannelInfo(channelId);
      channelName = info.name;
    }
    const query = `<@${userId}> in:${channelName}`;

    logger.info(`Fetching mentions in ${channelId} for ${userId}`);

    const searchResult = await this.slack.searchMessages(query, count, 1, 'timestamp', 'desc');
    let apiCalls = 1;

    // Enrich with thread metadata that search API doesn't provide
    const enrichResult = await this.slack.enrichSearchMatches(searchResult.messages);
    apiCalls += enrichResult.apiCalls;

    const mentions = [];
    for (const match of enrichResult.matches) {
      const isThreadReply = !!(match.thread_ts && match.thread_ts !== match.ts);

      const mention = {
        message_ts: match.ts,
        channel_id: match.channel?.id,
        channel_name: match.channel?.name || '',
        text: match.text,
        user_id: match.user || match.username,
        user_name: match.username || '',
        is_thread_reply: isThreadReply,
        thread_ts: isThreadReply ? match.thread_ts : null,
        permalink: match.permalink || null,
        created_at: match.ts ? new Date(parseFloat(match.ts) * 1000).toISOString() : null,
      };

      if (includeThreads && isThreadReply && match.channel?.id && match.thread_ts) {
        try {
          const threadData = await budget.optional(() => this.messageService.getCompleteThread(
            match.channel.id, match.thread_ts
          ));
          apiCalls += threadData.api_calls_made || 0;
          mention.complete_thread = {
            parent: threadData.parent,
            replies: threadData.replies,
          };
        } catch (err) {
          logger.warn(`Failed to fetch thread ${match.thread_ts}: ${err.message}`);
        }
      }

      mentions.push(mention);
    }

    return {
      mentions,
      total_mentions: searchResult.total,
      api_calls_made: apiCalls,
    };
  }
}

module.exports = MentionService;
