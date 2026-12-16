const MessageService = require('../../../src/services/messageService');

function setup() {
  const slack = {
    getUserInfo: jest.fn(async user => ({ name: user })),
    getThreadReplies: jest.fn(async () => ({
      messages: [{ user: 'parent' }, ...Array.from({ length: 200 }, (_, i) => ({ user: 'author' + (i % 2) }))],
    })),
  };
  const service = new MessageService(slack, new Map());
  return { service, slack };
}

test('a long thread needs only one profile lookup per author', async () => {
  const { service, slack } = setup();
  const thread = await service.getThreadReplies('C1', '1.0', 200);
  expect(thread.replies).toHaveLength(200);
  expect(thread.replies.every(reply => reply.user_name === reply.user)).toBe(true);
  expect(slack.getUserInfo).toHaveBeenCalledTimes(3);
});

test('concurrent callers share failures and the next lookup retries', async () => {
  const { service, slack } = setup();
  slack.getUserInfo.mockRejectedValueOnce(new Error('temporary failure'));
  await expect(Promise.all([service.getUserName('U1'), service.getUserName('U1')]))
    .resolves.toEqual(['Unknown', 'Unknown']);
  await expect(service.getUserName('U1')).resolves.toBe('U1');
  expect(slack.getUserInfo).toHaveBeenCalledTimes(2);
});

const CacheService = require('../../../src/services/cacheService');
const PaginationService = require('../../../src/services/paginationService');

function threads() {
  const cache = new CacheService();
  cache.enabled = true;
  const parent = { ts: '1', reply_count: 1, latest_reply: '2' };
  const slack = {
    getConversationHistory: jest.fn(async () => ({ messages: [parent] })),
    getThreadReplies: jest.fn(async () => ({ messages: [parent, { ts: '2' }] })),
  };
  const service = new MessageService(slack, cache, new PaginationService());
  return { service, slack, cache };
}

test('recent and direct reads reuse a full thread until history changes', async () => {
  const { service, slack } = threads();
  const recent = await service.getRecentMessages('C1');
  expect(recent.api_calls_made).toBe(2);
  expect(recent.messages[0].thread_replies).toHaveLength(1);
  const direct = await service.getCompleteThread('C1', '1');
  expect(direct).toMatchObject({ cached: true, api_calls_made: 0, parent: { ts: '1' } });
  expect(slack.getThreadReplies).toHaveBeenCalledTimes(1);
  slack.getConversationHistory.mockResolvedValueOnce({ messages: [{ ts: '1', reply_count: 2 }] });
  slack.getThreadReplies.mockResolvedValueOnce({ messages: [{ ts: '1' }, { ts: '2' }, { ts: '3' }] });
  expect((await service.getRecentMessages('C1')).total_thread_replies).toBe(2);
});

test('concurrent reads share pagination and keep independent results', async () => {
  const { service, slack } = threads();
  slack.getThreadReplies.mockResolvedValueOnce({ messages: [{ ts: '1' }], next_cursor: 'next' })
    .mockResolvedValueOnce({ messages: [{ ts: '2' }] });
  const [first, second] = await Promise.all([service.getCompleteThread('C1', '1'), service.getCompleteThread('C1', '1')]);
  expect(slack.getThreadReplies).toHaveBeenCalledTimes(2);
  expect(first.api_calls_made).toBe(2);
  expect(second.api_calls_made).toBe(0);
  first.replies[0].ts = 'changed';
  expect(second.replies[0].ts).toBe('2');
  await service.getCompleteThread('C2', '1');
  expect(slack.getThreadReplies).toHaveBeenCalledTimes(3);
});

test('failed loads are retried and a flush isolates earlier pending loads', async () => {
  const { service, slack, cache } = threads();
  slack.getThreadReplies.mockRejectedValueOnce(new Error('retry'));
  await expect(service.getCompleteThread('C1', '1')).rejects.toThrow('retry');
  let release;
  slack.getThreadReplies.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const old = service.getCompleteThread('C1', '1');
  cache.flush();
  await service.getCompleteThread('C1', '1');
  release({ messages: [{ ts: '1' }] });
  await old;
  expect((await service.getCompleteThread('C1', '1')).replies).toHaveLength(1);
  expect(slack.getThreadReplies).toHaveBeenCalledTimes(3);
});
