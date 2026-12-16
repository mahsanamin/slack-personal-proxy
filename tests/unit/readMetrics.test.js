const SlackClient = require('../../src/clients/slackClient');
const CacheService = require('../../src/services/cacheService');
const MessageService = require('../../src/services/messageService');
const { reuse } = require('../../src/utils/responseReuse');

let slack, cache;
beforeEach(() => {
  slack = new SlackClient();
  slack._throttleMs = 0;
  cache = new CacheService(slack.metrics);
});
afterEach(() => {
  cache.close();
  jest.useRealTimers();
});

test.each([true, false])('repeat workload = %s counts actual upstream savings and cache growth', async repeat => {
  const info = jest.fn(async () => ({ user: { name: 'synthetic' } }));
  slack.client = { users: { info } };
  const messages = new MessageService(slack, cache);
  const read = i => messages.getUserName('U' + (repeat ? 0 : i));
  await Promise.all(Array.from({ length: 50 }, (_, i) => read(i)));
  for (let i = 50; i < 100; i++) await read(i);
  const stats = cache.getStats();
  expect(info).toHaveBeenCalledTimes(repeat ? 1 : 100);
  expect(stats.keys).toBe(repeat ? 1 : 100);
  expect(stats.vsize).toBe(9 * stats.keys);
  expect(stats.by_method['users.info']).toMatchObject({
    hits: repeat ? 50 : 0, shared_loads: repeat ? 49 : 0,
    misses: stats.keys, queued_calls: stats.keys,
  });
  expect(JSON.stringify(stats)).not.toMatch(/synthetic|U0/);
});

test('response reuse separates waiters, hit age and TTL removal without exposing inputs', async () => {
  jest.useFakeTimers();
  const compute = jest.fn(async () => ({ text: 'private body' }));
  const read = () => reuse(cache, ['private query'], 2, compute);
  await Promise.all([read(), read()]);
  jest.advanceTimersByTime(1250);
  await read();
  jest.advanceTimersByTime(1000);
  await read();
  expect(compute).toHaveBeenCalledTimes(2);
  const stats = cache.getStats();
  expect(stats.by_method['search.messages']).toMatchObject({
    hits: 1, shared_loads: 1, misses: 2, evictions: 1,
    hit_age_ms_total: 1250, hit_age_ms_max: 1250,
  });
  expect(JSON.stringify(stats)).not.toContain('private');
  cache.flush();
  expect(cache.getStats().by_method['search.messages'].evictions).toBe(2);
  expect(cache.storedAt.size).toBe(0);
});

test('queue includes time behind another call and spacing, excluding own execution', async () => {
  jest.useFakeTimers();
  slack._throttleMs = 40;
  const work = () => new Promise(resolve => setTimeout(resolve, 25));
  const calls = Promise.all([slack._throttle(work, 'users.info'), slack._throttle(work, 'users.info')]);
  await jest.advanceTimersByTimeAsync(100);
  await calls;
  expect(cache.getStats().by_method['users.info']).toMatchObject({
    queued_calls: 2, queue_wait_ms_total: 40, queue_wait_ms_max: 40,
  });
});

test('history counts only exact repeats in a fixed window, without serving stale data', async () => {
  jest.useFakeTimers();
  const history = jest.fn(async () => ({ messages: [{ text: 'private body' }] }));
  slack.client = { conversations: { history } };
  const read = (latest = '2') => slack.getConversationHistory('private channel', 20, null, '1', latest);
  await read();
  jest.advanceTimersByTime(4000);
  await read();
  await read('3');
  jest.advanceTimersByTime(1000);
  await read();
  expect(history).toHaveBeenCalledTimes(4);
  expect(cache.getStats().by_method['conversations.history']).toMatchObject({
    history_pages: 4, repeat_pages: 1, queued_calls: 4, hits: 0,
  });
  for (let i = 0; i < 300; i++) await read(String(i));
  expect(slack.metrics.ranges.size).toBe(256);
  expect(JSON.stringify(cache.getStats())).not.toContain('private');
  expect(new SlackClient().metrics.snapshot()).toEqual({});
});

test.each([true, false])('history repeat workload = %s measures potential savings only', async repeat => {
  jest.useFakeTimers();
  const history = jest.fn(async () => ({ messages: [] }));
  slack.client = { conversations: { history } };
  for (let i = 0; i < 100; i++) {
    await slack.getConversationHistory('C', 20, null, '1', String(repeat ? 2 : i + 2));
    jest.advanceTimersByTime(25);
  }
  expect(history).toHaveBeenCalledTimes(100);
  expect(cache.getStats().by_method['conversations.history']).toMatchObject({
    history_pages: 100, repeat_pages: repeat ? 99 : 0,
  });
  expect(slack.metrics.ranges.size).toBe(repeat ? 1 : 100);
  expect(cache.getStats().keys).toBe(0);
});
