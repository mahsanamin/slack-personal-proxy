jest.mock('../../../src/config', () => ({
  ...jest.requireActual('../../../src/config'),
  enableWriteOps: true,
  persistentCache: { enabled: true, maxFetchOnSync: 100 },
}));

const fs = require('fs');
const os = require('os');
const path = require('path');
const CacheService = require('../../../src/services/cacheService');
const MessageService = require('../../../src/services/messageService');
const PaginationService = require('../../../src/services/paginationService');
const PersistentCacheService = require('../../../src/services/persistentCacheService');

let cache, slack, service, replies;
beforeEach(() => {
  cache = new CacheService();
  cache.enabled = true;
  replies = [{ ts: '2' }];
  slack = {
    getThreadReplies: jest.fn(async (channel, ts) => ({
      messages: [{ ts, reply_count: replies.length }, ...replies],
    })),
    postMessage: jest.fn(async () => ({ ok: true, ts: '3' })),
    deleteMessage: jest.fn(async () => ({ ok: true, ts: '2' })),
    openDmChannel: jest.fn(async () => ({ id: 'D1' })),
  };
  service = new MessageService(slack, cache, new PaginationService(), {
    canWriteChannel: () => ({ allowed: true }),
    resolveUserTarget: () => 'U1',
    canSendDmToUser: () => ({ allowed: true }),
  });
});
afterEach(() => cache.close());

function read(channel = 'C1', ts = '1') {
  return Promise.all([
    service.getCompleteThread(channel, ts),
    service.getThreadReplies(channel, ts, 1),
    service.getThreadReplies(channel, ts, 10),
  ]);
}

test.each([
  ['C1', 'sendMessage', 'C1'],
  ['D1', 'sendDirectMessage', 'user'],
  ['D1', 'sendApprovedDirectMessage', 'U1'],
])('%s %s refreshes every count and keeps other threads warm', async (channel, method, target) => {
  await read(channel);
  await read(channel, '10');
  await read('C2');
  await service[method](target, 'reply', '1');
  replies.push({ ts: '3' });
  expect((await read(channel)).map(r => r.reply_count)).toEqual([2, 1, 2]);
  expect((await read(channel, '10')).every(r => r.cached)).toBe(true);
  expect((await read('C2')).every(r => r.cached)).toBe(true);
});

test('deleting the final reply refreshes the parent and all slices', async () => {
  await read();
  replies = [];
  await read('C1', '10');
  await service.deleteMessage('C1', '2');
  expect((await read()).map(r => r.replies)).toEqual([[], [], []]);
  expect((await read('C1', '10')).every(r => r.cached)).toBe(true);
});

test('a reply found in a longer result also invalidates the shorter slice', async () => {
  replies.push({ ts: '3' });
  await read();
  replies.pop();
  await service.deleteMessage('C1', '3');
  expect((await read())[1].parent_message.reply_count).toBe(1);
});

test('failed writes leave cached reads alone', async () => {
  await read();
  slack.postMessage.mockRejectedValueOnce(new Error('failed'));
  slack.deleteMessage.mockResolvedValueOnce({ ok: false });
  await expect(service.sendMessage('C1', 'reply', '1')).rejects.toThrow('failed');
  await service.deleteMessage('C1', '2');
  expect((await read()).every(r => r.cached)).toBe(true);
});

test.each(['send', 'delete'])('%s detaches pending reads and prevents stale refills', async action => {
  const release = [];
  for (let i = 0; i < 3; i++) {
    slack.getThreadReplies.mockImplementationOnce(() => new Promise(resolve => release.push(resolve)));
  }
  const old = read();
  if (action === 'send') await service.sendMessage('C1', 'reply', '1');
  else await service.deleteMessage('C1', '2');
  replies = action === 'send' ? [{ ts: '3' }] : [];
  const fresh = await read();
  release.forEach(resolve => resolve({ messages: [{ ts: '1' }, { ts: '2' }] }));
  await old;
  for (const result of [...fresh, ...await read()]) expect(result.replies.map(r => r.ts)).toEqual(replies.map(r => r.ts));
  expect(slack.getThreadReplies).toHaveBeenCalledTimes(6);
});

test('a deleted last reply disappears from saved deltas too', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thread-write-'));
  try {
    const disk = new PersistentCacheService(dir);
    await disk.initialize();
    service.persistentCache = disk;
    await service.getCompleteThread('C1', '1');
    expect(disk.readThreadMeta('C1', '1').lastTs).toBe('2');
    await service.deleteMessage('C1', '2');
    replies = [];
    expect((await service.getCompleteThread('C1', '1')).replies).toEqual([]);
    expect(disk.readThreadMeta('C1', '1')).toMatchObject({ lastTs: null, replyCount: 0 });
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('deleting outside the only cached slice refreshes its parent metadata', async () => {
  replies.push({ ts: '3' });
  await service.getThreadReplies('C1', '1', 1);
  replies.pop();
  await service.deleteMessage('C1', '3');
  const slice = await service.getThreadReplies('C1', '1', 1);
  expect(slice.parent_message.reply_count).toBe(1);
});

test('a permalink cached by reply timestamp follows writes to its parent', async () => {
  slack.getThreadReplies.mockResolvedValueOnce({ messages: [{ ts: '1' }, { ts: '2' }] });
  await service.getCompleteThread('C1', '2');
  await service.sendMessage('C1', 'reply', '1');
  slack.getThreadReplies.mockResolvedValueOnce({ messages: [{ ts: '1' }, { ts: '2' }, { ts: '3' }] });
  expect((await service.getCompleteThread('C1', '2')).reply_count).toBe(2);
});

test('a cold pending permalink cannot restore an old thread after a send', async () => {
  let release;
  slack.getThreadReplies.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const old = service.getCompleteThread('C1', '2');
  await service.sendMessage('C1', 'reply', '1');
  slack.getThreadReplies.mockResolvedValueOnce({ messages: [{ ts: '1' }, { ts: '2' }, { ts: '3' }] });
  const fresh = await service.getCompleteThread('C1', '2');
  release({ messages: [{ ts: '1' }, { ts: '2' }] });
  await old;
  expect(fresh.reply_count).toBe(2);
  expect((await service.getCompleteThread('C1', '2')).reply_count).toBe(2);
});
