const { EventEmitter } = require('node:events');
const budget = require('../../../src/utils/readBudget');
const { formatSuccessResponse } = require('../../../src/utils/helpers');
const { reuse } = require('../../../src/utils/responseReuse');
const requestLog = require('../../../src/middleware/requestLog');
const SlackClient = require('../../../src/clients/slackClient');
const MessageService = require('../../../src/services/messageService');
const SearchService = require('../../../src/services/searchService');
const PaginationService = require('../../../src/services/paginationService');

jest.mock('../../../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const limited = { code: 'slack_webapi_rate_limited_error', retryAfter: 30 };
const retryable = { code: 'READ_TIMEOUT', status: 503, details: { retryable: true } };

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

function setup() {
  const slack = new SlackClient();
  slack._throttleMs = 0;
  slack.client = {
    conversations: { replies: jest.fn(), history: jest.fn() },
    users: { info: jest.fn() },
    search: { messages: jest.fn() },
  };
  const messages = new MessageService(slack, new Map(), new PaginationService());
  return { slack, messages };
}

test('30s Retry-After rejects both readers immediately and leaves other queues available', async () => {
  const { slack } = setup();
  const call = jest.fn().mockRejectedValueOnce(limited).mockResolvedValue('later');
  const read = () => budget.run(() => slack._throttle(call));
  await Promise.all([read(), read()].map(p => expect(p).rejects.toMatchObject(retryable)));
  expect(call).toHaveBeenCalledTimes(1);
  await expect(slack._throttle(() => 'ok', 'other')).resolves.toBe('ok');
  await jest.advanceTimersByTimeAsync(30000);
  await expect(read()).resolves.toBe('later');
});

test('short rate limit retries the read within its original deadline', async () => {
  const { slack } = setup();
  const call = jest.fn().mockRejectedValueOnce({ ...limited, retryAfter: 1 }).mockResolvedValue('ok');
  const read = budget.run(() => slack._throttle(call));
  await jest.advanceTimersByTimeAsync(1000);
  await expect(read).resolves.toBe('ok');
  expect(call).toHaveBeenCalledTimes(2);
});

test.each(['chat.postMessage', 'chat.delete', 'conversations.open'])('%s never retries', async method => {
  const { slack } = setup();
  const call = jest.fn().mockRejectedValue(limited);
  await expect(budget.run(() => slack._throttle(call, method))).rejects.toEqual(limited);
  await jest.advanceTimersByTimeAsync(30000);
  expect(call).toHaveBeenCalledTimes(1);
});

test('late queue release skips expired work even after a wall clock jump', async () => {
  const { slack } = setup();
  let release;
  const busy = slack._throttle(() => new Promise(resolve => { release = resolve; }));
  const call = jest.fn();
  const queued = expect(budget.run(() => slack._throttle(call))).rejects.toMatchObject(retryable);
  jest.setSystemTime(0);
  await jest.advanceTimersByTimeAsync(20000);
  await queued;
  release();
  await busy;
  await slack._throttle(() => 'next');
  expect(call).not.toHaveBeenCalled();
});

test('a slow author leaves IDs and partial metadata without caching the incomplete thread', async () => {
  const { slack, messages } = setup();
  slack.client.conversations.replies.mockResolvedValue({ messages: [{ ts: '1', user: 'U1' }] });
  slack.client.users.info.mockImplementation(() => new Promise(() => {}));
  const result = budget.run(async () => formatSuccessResponse(await messages.getCompleteThread('C1', '1')));
  await jest.advanceTimersByTimeAsync(19500);
  expect(await result).toMatchObject({
    meta: { partial: true }, data: { parent: { user: 'U1', user_name: 'U1' } },
  });
  expect(messages.cache.size).toBe(0);
});

test('search and recent keep base results when optional replies are rate limited', async () => {
  const { slack, messages } = setup();
  const search = new SearchService(slack, new Map(), messages);
  slack.client.search.messages.mockResolvedValue({ messages: { matches: [
    { ts: '2', channel: { id: 'C1' }, permalink: '?thread_ts=1', user: 'U1' },
  ] } });
  slack.client.conversations.history.mockResolvedValue({ messages: [{ ts: '1', reply_count: 1 }] });
  slack.client.conversations.replies.mockRejectedValue(limited);
  const result = await budget.run(() => search.searchMessages('hello', 5, true, 'timestamp', { unrestricted: true }));
  expect(result).toMatchObject({ partial: true, results: [{ message: { user: 'U1' } }] });
  const recent = await budget.run(async () => formatSuccessResponse(await messages.getRecentMessages('C1')));
  expect(recent).toMatchObject({ meta: { partial: true }, data: { messages: [{ ts: '1', thread_truncated: true }] } });
  expect(slack.client.conversations.replies).toHaveBeenCalledTimes(1);
});

function reader(fn) {
  const res = Object.assign(new EventEmitter(), { locals: {} });
  let result;
  requestLog({ method: 'GET', path: '/test' }, res, () => { result = fn(); });
  return { result, close: () => res.emit('close') };
}

test('disconnect detaches the initiator while another reader finishes shared pagination', async () => {
  const { slack, messages } = setup();
  let release;
  const replies = slack.client.conversations.replies;
  replies.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
    .mockResolvedValueOnce({ messages: [{ ts: '2' }] });
  const read = () => messages.getCompleteThread('C1', '1');
  const first = reader(read);
  const second = reader(read);
  await jest.advanceTimersByTimeAsync(0);
  first.close();
  await expect(first.result).rejects.toMatchObject(retryable);
  release({ messages: [{ ts: '1' }], response_metadata: { next_cursor: 'page2' } });
  await expect(second.result).resolves.toMatchObject({ replies: [{ ts: '2' }] });
  expect(replies).toHaveBeenCalledTimes(2);
});

test('disconnecting the last response reuse waiter stops subsequent pages', async () => {
  const page = jest.fn().mockImplementationOnce(() => new Promise(resolve =>
    setTimeout(() => resolve({ items: [1], next_cursor: 'next' }), 500)));
  const load = () => new PaginationService().fetchAll(page);
  const first = reader(() => reuse(new Map(), ['test'], 0, load));
  first.close();
  await expect(first.result).rejects.toMatchObject(retryable);
  await jest.advanceTimersByTimeAsync(1000);
  expect(page).toHaveBeenCalledTimes(1);
});

test('a later reader can finish after the first reader expires', async () => {
  const { messages, slack } = setup();
  slack.client.conversations.replies.mockImplementation(() => new Promise(resolve =>
    setTimeout(() => resolve({ messages: [{ ts: '1' }] }), 21000)));
  const read = () => budget.run(() => messages.getCompleteThread('C1', '1'));
  const first = expect(read()).rejects.toMatchObject(retryable);
  await jest.advanceTimersByTimeAsync(2000);
  const late = read();
  await jest.advanceTimersByTimeAsync(19000);
  await first;
  await expect(late).resolves.toMatchObject({ parent: { ts: '1' } });
  expect(slack.client.conversations.replies).toHaveBeenCalledTimes(1);
});

test('a cold directory crawl does not continue after the sole reader disconnects', async () => {
  const ChannelService = require('../../../src/services/channelService');
  const listChannels = jest.fn().mockImplementationOnce(() => new Promise(resolve =>
    setTimeout(() => resolve({ channels: [], next_cursor: 'next' }), 1000)));
  const service = new ChannelService({ teamId: 'T', currentUserId: 'U', listChannels },
    new Map(), new PaginationService());
  const first = reader(() => service.listChannels({ unrestricted: true }));
  first.close();
  await expect(first.result).rejects.toMatchObject(retryable);
  await jest.advanceTimersByTimeAsync(1000);
  expect(listChannels).toHaveBeenCalledTimes(1);
  expect(service.cache.size).toBe(0);
});
