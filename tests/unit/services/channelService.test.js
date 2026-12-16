const ChannelService = require('../../../src/services/channelService');
const CacheService = require('../../../src/services/cacheService');

jest.mock('../../../src/config', () => ({
  enableCaching: true,
  logLevel: 'error',
  nodeEnv: 'test',
  cache: { channelTtl: 300, channelListTtl: 43200 },
}));

jest.mock('../../../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const ITEMS = [
  { id: 'C1', name: 'general', num_members: 3 },
  { id: 'C2', name: 'secret', is_private: true, num_members: 1 },
];

function memoryStore(initial = null) {
  let entry = initial;
  return {
    read: jest.fn(() => entry),
    write: jest.fn((e) => { entry = e; }),
  };
}

function build({ store = memoryStore(), fetchAllChannels, memberStore = memoryStore(), fetchMemberChannels } = {}) {
  const pagination = {
    fetchAllChannels: fetchAllChannels || jest.fn(async () => ({ items: ITEMS, api_calls: 1 })),
    fetchMemberChannels: fetchMemberChannels || jest.fn(async () => ({ items: [ITEMS[0]], api_calls: 1 })),
  };
  const service = new ChannelService({ teamId: 'T1', currentUserId: 'U1' }, new CacheService(), pagination, {}, store, memberStore);
  return { service, pagination, store, memberStore };
}

const FULL = { unrestricted: true, canWrite: true, readable: null };

describe('ChannelService channel list cache', () => {
  test('crawls once, then serves from memory', async () => {
    const { service, pagination } = build();
    const first = await service.listChannels(FULL);
    const second = await service.listChannels(FULL);
    expect(pagination.fetchAllChannels).toHaveBeenCalledTimes(1);
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(second.channels).toHaveLength(2);
  });

  test('saves the list to disk and a new service reuses it without calling Slack', async () => {
    const store = memoryStore();
    await build({ store }).service.listChannels(FULL);
    expect(store.write).toHaveBeenCalledTimes(1);

    const restarted = build({ store });
    const result = await restarted.service.listChannels(FULL);
    expect(restarted.pagination.fetchAllChannels).not.toHaveBeenCalled();
    expect(result.cached).toBe(true);
    expect(result.channels).toHaveLength(2);
  });

  const snapshot = () => ({
    account: 'T1:U1', fetched_at: Date.now() - 13 * 3600 * 1000,
    data: { channels: ITEMS, total_count: 2, truncated: true },
  });

  test('20 scoped reads finish before one delayed refresh, while explicit refresh waits', async () => {
    let release;
    const fetchAllChannels = jest.fn(() => new Promise(resolve => { release = resolve; }));
    const old = snapshot();
    const { service } = build({ store: memoryStore(old), fetchAllChannels });
    const calls = Array.from({ length: 20 }, (_, i) => service.listChannels({
      unrestricted: false, readable: new Set([ITEMS[i % 2].id]),
    }));
    const explicit = service.listChannels(FULL, { refresh: true });
    const results = await Promise.all(calls);
    results.forEach((result, i) => {
      expect(result).toMatchObject({
        cached: true, stale: true, fetched_at: old.fetched_at, truncated: true,
        total_count: 1, channels: [ITEMS[i % 2]],
      });
    });
    expect(fetchAllChannels).toHaveBeenCalledTimes(1);
    release({ items: [], api_calls: 1 });
    expect(await explicit).toMatchObject({ cached: false, channels: [], truncated: false });
    expect(await service.listChannels(FULL)).toMatchObject({ cached: true, channels: [] });
    expect(fetchAllChannels).toHaveBeenCalledTimes(1);
  });

  test.each([
    { fetched_at: Date.now() - 37 * 3600 * 1000 },
    { fetched_at: Date.now() + 60000 },
    { account: undefined }, { account: 'T2:U1' }, { account: 'T1:U2' },
  ])('unusable copy %j cannot be served even after failure', async overrides => {
    const store = memoryStore({ ...snapshot(), ...overrides });
    const { service } = build({ store, fetchAllChannels: jest.fn().mockRejectedValue(new Error('limited')) });
    expect(service.peekChannelList()).toBeNull();
    await expect(service.listChannels(FULL)).rejects.toThrow('limited');
  });

  test('failed background refresh retains the original date and permits retry', async () => {
    const old = snapshot();
    const fetchAllChannels = jest.fn().mockRejectedValueOnce(new Error('limited'))
      .mockResolvedValueOnce({ items: ITEMS, api_calls: 1 });
    const { service, store } = build({ store: memoryStore(old), fetchAllChannels });
    const result = await service.listChannels(FULL);
    expect(result.stale).toBe(true);
    await service._inflight.all;
    expect(store.write).not.toHaveBeenCalled();
    expect(service.peekChannelList().fetched_at).toBe(old.fetched_at);
    await service.listChannels(FULL, { refresh: true });
    expect(fetchAllChannels).toHaveBeenCalledTimes(2);
  });

  test('switching accounts isolates memory, disk and a late crawl', async () => {
    let release;
    const fetchAllChannels = jest.fn().mockResolvedValueOnce({ items: ITEMS })
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValueOnce({ items: [] });
    const { service, store } = build({ fetchAllChannels });
    await service.listChannels(FULL);
    const prior = service.listChannels(FULL, { refresh: true });
    service.slack.currentUserId = 'U2';
    expect(service.peekChannelList()).toBeNull();
    expect((await service.listChannels(FULL)).channels).toEqual([]);
    release({ items: ITEMS });
    await expect(prior).rejects.toThrow('account changed');
    expect(store.read().account).toBe('T1:U2');
    expect(service.peekChannelList().channels).toEqual([]);
  });

  test('stale group DMs remain scoped and carry the older date and truncation', async () => {
    const old = snapshot();
    old.data.channels = ['G1', 'G2'].map(id => ({ id, is_group_dm: true }));
    const { service } = build({ memberStore: memoryStore(old) });
    const result = await service.listChannels({ readable: new Set(['C1', 'G1']) });
    expect(result.channels.map(c => c.id)).toEqual(['C1', 'G1']);
    expect(result).toMatchObject({ stale: true, truncated: true, fetched_at: old.fetched_at });
  });

  test('refresh asks Slack again even when a fresh list is saved', async () => {
    const { service, pagination } = build();
    await service.listChannels(FULL);
    await service.listChannels(FULL, { refresh: true });
    expect(pagination.fetchAllChannels).toHaveBeenCalledTimes(2);
  });

  test('concurrent callers share one crawl', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const fetchAllChannels = jest.fn(async () => { await gate; return { items: ITEMS, api_calls: 1 }; });
    const { service } = build({ fetchAllChannels });
    const calls = [service.listChannels(FULL), service.listChannels(FULL, { refresh: true }), service.listChannels(FULL, { refresh: true })];
    release();
    await Promise.all(calls);
    expect(fetchAllChannels).toHaveBeenCalledTimes(1);
  });

  test('a failed refresh serves the older saved list and marks it stale', async () => {
    const saved = { account: 'T1:U1', fetched_at: Date.now() - 1000, data: { channels: [{ id: 'CSAVED', name: 'saved' }] } };
    const fetchAllChannels = jest.fn(async () => { throw new Error('ratelimited'); });
    const { service } = build({ store: memoryStore(saved), fetchAllChannels });
    const result = await service.listChannels(FULL, { refresh: true });
    expect(result.stale).toBe(true);
    expect(result.channels.map((c) => c.id)).toEqual(['CSAVED']);
  });

  test('a failed crawl with nothing saved still throws', async () => {
    const fetchAllChannels = jest.fn(async () => { throw new Error('ratelimited'); });
    const { service } = build({ fetchAllChannels });
    await expect(service.listChannels(FULL)).rejects.toThrow('ratelimited');
  });

  test('a failed crawl does not leave the next call stuck on it', async () => {
    const fetchAllChannels = jest.fn()
      .mockRejectedValueOnce(new Error('ratelimited'))
      .mockResolvedValueOnce({ items: ITEMS, api_calls: 1 });
    const { service } = build({ fetchAllChannels });
    await expect(service.listChannels(FULL)).rejects.toThrow();
    const result = await service.listChannels(FULL);
    expect(result.channels).toHaveLength(2);
  });

  test('member metadata stays local to the scoped caller sharing a cold crawl', async () => {
    const old = snapshot();
    const { service } = build({ memberStore: memoryStore(old) });
    const [scoped, full] = await Promise.all([
      service.listChannels({ readable: new Set(['G1']) }),
      service.listChannels(FULL),
    ]);
    expect(scoped.stale).toBe(true);
    expect(full.stale).toBeFalsy();
    expect(full.truncated).toBe(false);
    expect(full.fetched_at).toBeGreaterThan(old.fetched_at);
  });

  test('a stale workspace list does not wait for a missing member list', async () => {
    let release;
    const fetchMemberChannels = jest.fn(() => new Promise(resolve => { release = resolve; }));
    const { service } = build({ store: memoryStore(snapshot()), fetchMemberChannels });
    const result = await service.listChannels({ readable: new Set(['C1', 'G1']) });
    expect(result.channels.map(c => c.id)).toEqual(['C1']);
    expect(result.incomplete).toBe(true);
    release({ items: [] });
    await service._inflight.member;
  });

  test('a scoped key still only sees its channels from the saved list', async () => {
    const { service } = build();
    const scoped = { unrestricted: false, canWrite: false, readable: new Set(['C1']) };
    const result = await service.listChannels(scoped);
    expect(result.channels.map((c) => c.id)).toEqual(['C1']);
  });

  test('a scoped key also sees the group DMs it was given, from the member list', async () => {
    const fetchMemberChannels = jest.fn(async () => ({
      items: [ITEMS[0], { id: 'CGDM1', name: 'Project-Crew', is_mpim: true, is_private: true }, { id: 'CGDM2', name: 'other-group', is_mpim: true }],
      api_calls: 1,
    }));
    const { service } = build({ fetchMemberChannels });
    const scoped = { unrestricted: false, canWrite: true, readable: new Set(['C1', 'CGDM1']) };
    const result = await service.listChannels(scoped);
    expect(result.channels.map((c) => c.id)).toEqual(['C1', 'CGDM1']);
    expect(result.channels[1].is_group_dm).toBe(true);
    expect(result.total_count).toBe(2);
  });

  test('a scoped key whose channels are all in the workspace list does not fetch the member list', async () => {
    const { service, pagination } = build();
    const scoped = { unrestricted: false, canWrite: false, readable: new Set(['C1']) };
    await service.listChannels(scoped);
    expect(pagination.fetchMemberChannels).not.toHaveBeenCalled();
  });

  test('a failing member list does not break a scoped channel list', async () => {
    const fetchMemberChannels = jest.fn(async () => { throw new Error('ratelimited'); });
    const { service } = build({ fetchMemberChannels });
    const scoped = { unrestricted: false, canWrite: false, readable: new Set(['C1', 'CGDM1']) };
    const result = await service.listChannels(scoped);
    expect(result.channels.map((c) => c.id)).toEqual(['C1']);
  });

  test('member list calls the member method only and is saved separately', async () => {
    const { service, pagination, memberStore, store } = build();
    const result = await service.listMemberChannels();
    expect(result.channels.map((c) => c.id)).toEqual(['C1']);
    expect(pagination.fetchMemberChannels).toHaveBeenCalledTimes(1);
    expect(pagination.fetchAllChannels).not.toHaveBeenCalled();
    expect(memberStore.write).toHaveBeenCalledTimes(1);
    expect(store.write).not.toHaveBeenCalled();
    await service.listMemberChannels();
    expect(pagination.fetchMemberChannels).toHaveBeenCalledTimes(1);
  });

  test('peekChannelList never calls Slack and reports whether the saved list is fresh', () => {
    const fresh = build({ store: memoryStore({ account: 'T1:U1', fetched_at: Date.now() - 1000, data: { channels: [{ id: 'CA', name: 'a' }] } }) });
    expect(fresh.service.peekChannelList().fresh).toBe(true);
    const old = build({ store: memoryStore({ account: 'T1:U1', fetched_at: Date.now() - 20 * 3600 * 1000, data: { channels: [{ id: 'CA', name: 'a' }] } }) });
    expect(old.service.peekChannelList().fresh).toBe(false);
    expect(build().service.peekChannelList()).toBeNull();
    expect(old.pagination.fetchAllChannels).not.toHaveBeenCalled();
  });

  test('warmChannelList builds the full list in the background once, and skips a fresh one', async () => {
    const { service, pagination } = build();
    service.warmChannelList();
    service.warmChannelList();
    expect(service.isFullListLoading()).toBe(true);
    await service._inflight.all;
    expect(pagination.fetchAllChannels).toHaveBeenCalledTimes(1);
    service.warmChannelList();
    expect(pagination.fetchAllChannels).toHaveBeenCalledTimes(1);
  });

  test('warmChannelList force only rebuilds a list that is over an hour old', async () => {
    const recent = build({ store: memoryStore({ account: 'T1:U1', fetched_at: Date.now() - 60 * 1000, data: { channels: [{ id: 'CA', name: 'a' }] } }) });
    recent.service.warmChannelList({ force: true });
    expect(recent.pagination.fetchAllChannels).not.toHaveBeenCalled();

    const aged = build({ store: memoryStore({ account: 'T1:U1', fetched_at: Date.now() - 2 * 3600 * 1000, data: { channels: [{ id: 'CA', name: 'a' }] } }) });
    aged.service.warmChannelList({ force: true });
    await aged.service._inflight.all;
    expect(aged.pagination.fetchAllChannels).toHaveBeenCalledTimes(1);
  });

  test('a background build that fails does not crash and can be retried', async () => {
    const fetchAllChannels = jest.fn().mockRejectedValueOnce(new Error('ratelimited')).mockResolvedValueOnce({ items: ITEMS, api_calls: 1 });
    const { service } = build({ fetchAllChannels });
    service.warmChannelList();
    await service._inflight.all.catch(() => {});
    await new Promise((r) => setImmediate(r));
    service.warmChannelList();
    await service._inflight.all;
    expect(fetchAllChannels).toHaveBeenCalledTimes(2);
  });
});
