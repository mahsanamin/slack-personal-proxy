jest.mock('../../../src/config', () => ({
  ...jest.requireActual('../../../src/config'),
  persistentCache: { enabled: true, maxFetchOnSync: 200 },
  maxPaginationCalls: 4,
}));

const fs = require('fs');
const os = require('os');
const path = require('path');
const MessageService = require('../../../src/services/messageService');
const PersistentCacheService = require('../../../src/services/persistentCacheService');

const range = (start, length) => Array.from({ length }, (_, i) => ({ ts: String(start + i) }));
const timestamps = rows => rows.map(row => row.ts);
const parent = { ts: '1', reply_count: 250 };

describe.each(['history', 'replies'])('persistent %s', kind => {
  const thread = kind === 'replies';
  let disk, service, page;
  const read = () => thread ? service.getCompleteThread('C', '1') : service.getRecentMessages('C', 500, false);
  const saved = () => thread ? disk.readThreadReplies('C', '1') : disk.readLastMessages('C', 500);
  const meta = () => thread ? disk.readThreadMeta('C', '1') : disk.readMeta('C');
  const batch = (rows, cursor) => ({
    messages: thread ? [parent, ...rows] : rows,
    next_cursor: cursor,
  });

  beforeEach(async () => {
    disk = new PersistentCacheService(fs.mkdtempSync(path.join(os.tmpdir(), 'gaps-')));
    await disk.initialize();
    page = jest.fn();
    service = new MessageService({
      getConversationHistory: (_, limit, cursor, oldest) => page(cursor, oldest),
      getThreadReplies: (_, ts, limit, cursor, oldest) => limit === 1 ? { messages: [parent] } : page(cursor, oldest),
    }, new Map(), null, null, disk);
  });
  afterEach(() => fs.rmSync(disk.dataDir, { recursive: true }));

  function pages(start, fail = false) {
    const rows = range(start, 250);
    if (!thread) rows.reverse();
    page.mockResolvedValueOnce(batch(rows.slice(0, 199), 'more'));
    if (fail) page.mockRejectedValueOnce(new Error('interrupted'));
    else page.mockResolvedValueOnce(batch(rows.slice(198)));
  }

  test('cold and delta retries survive interruption, overlapping pages and concurrent readers', async () => {
    pages(2, true);
    await expect(read()).rejects.toThrow('interrupted');
    expect(meta()).toBeNull();
    pages(2);
    const cold = await read();
    expect(cold.api_calls_made).toBe(thread ? 3 : 2);
    expect(timestamps(saved())).toEqual(timestamps(range(2, 250)));
    pages(252, true);
    await expect(read()).rejects.toThrow('interrupted');
    expect(meta().lastTs).toBe('251');
    pages(252);
    page.mockResolvedValueOnce(batch([{ ts: '501' }]));
    const results = await Promise.all([read(), read()]);
    expect(page.mock.calls.slice(-3)).toEqual([[null, '251'], ['more', '251'], [null, '501']]);
    const expected = timestamps(range(2, 500));
    for (const result of results) {
      expect(result.truncated).toBe(false);
      expect(timestamps(result.replies || result.messages)).toEqual(expected);
    }
    expect(timestamps(saved())).toEqual(expected);
    expect(meta()[thread ? 'replyCount' : 'messageCount']).toBe(500);
  });

  test('a broken cursor chain leaves the checkpoint untouched', async () => {
    page.mockResolvedValueOnce({ ...batch(range(2, 10)), has_more: true });
    expect((await read()).truncated).toBe(true);
    page.mockResolvedValue(batch(range(2, 10), 'loop'));
    expect((await read()).truncated).toBe(true);
    expect(meta()).toBeNull();
    expect(saved()).toEqual([]);
  });

  test('replaying a data write after metadata failure is idempotent', async () => {
    jest.spyOn(disk, thread ? 'writeThreadMeta' : 'writeMeta').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    pages(2);
    await expect(read()).rejects.toThrow('disk full');
    pages(2);
    await read();
    expect(timestamps(saved())).toEqual(timestamps(range(2, 250)));
    expect(meta().lastTs).toBe('251');
  });
});

test('the page cap marks embedded replies incomplete without saving a partial delta', async () => {
  const disk = new PersistentCacheService(fs.mkdtempSync(path.join(os.tmpdir(), 'gaps-')));
  try {
    await disk.initialize();
    disk.appendThreadReplies('C', '1', [{ ts: '2' }]);
    let cursor = 2;
    const slack = {
      getConversationHistory: async () => ({ messages: [parent] }),
      getThreadReplies: async () => ({
        messages: [parent, { ts: String(++cursor) }],
        next_cursor: String(cursor),
      }),
    };
    const service = new MessageService(slack, new Map(), null, null, disk);
    const result = await service.getRecentMessages('C');
    expect(result.api_calls_made).toBe(5);
    expect(result.messages[0].thread_truncated).toBe(true);
    expect(timestamps(result.messages[0].thread_replies)).toEqual(timestamps(range(2, 5)));
    expect(disk.readThreadMeta('C', '1')).toMatchObject({ lastTs: '2', replyCount: 1 });
    expect(disk.readThreadReplies('C', '1')).toEqual([{ ts: '2' }]);
  } finally {
    fs.rmSync(disk.dataDir, { recursive: true });
  }
});
