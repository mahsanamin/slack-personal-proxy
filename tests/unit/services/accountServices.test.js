const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('../../../src/config');
const SlackClient = require('../../../src/clients/slackClient');
const AccountServices = require('../../../src/services/accountServices');
const { reuse } = require('../../../src/utils/responseReuse');
const { FULL_ACCESS, resolveAccess } = require('../../../src/services/keyAccess');

jest.mock('../../../src/config', () => ({
  enableCaching: true,
  persistentCache: { enabled: true },
  whitelist: { dmUsers: [], writeChannels: [] },
  cache: { channelListTtl: 3600 },
}));
jest.mock('../../../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const first = () => ({ teamId: 'T1', currentUserId: 'U1' });
beforeEach(() => {
  config.dataDir = config.persistentCache.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-cache-'));
  jest.spyOn(SlackClient.prototype, 'initialize').mockImplementation(async function (identity) {
    Object.assign(this, await identity, { ready: true, client: {} });
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(config.dataDir, { recursive: true, force: true });
});

function directory(services, name) {
  const fetch = async () => ({ items: [{ id: 'C1', name }, { id: 'C2', name: 'restricted' }] });
  services.paginationService.fetchAllChannels = fetch;
  services.paginationService.fetchMemberChannels = fetch;
}

test.each([['T1', 'U2'], ['T2', 'U1']])('isolates shared IDs on switch to %s/%s and restart', async (teamId, currentUserId) => {
  const second = () => ({ teamId, currentUserId });
  const accounts = new AccountServices();
  await accounts.connect(first);
  const old = accounts.current;
  directory(old, 'old');
  await old.channelService.listChannels(FULL_ACCESS);
  await old.channelService.listMemberChannels();
  old.persistentCacheService.appendMessages('C1', [{ ts: '1', text: 'old' }]);
  old.persistentCacheService.appendThreadReplies('C1', '1', [{ ts: '2', text: 'old' }]);

  let finishList, finishHistory, finishReuse;
  old.paginationService.fetchAllChannels = () => new Promise(resolve => { finishList = resolve; });
  old.slackClient.getConversationHistory = () => new Promise(resolve => { finishHistory = resolve; });
  const list = old.channelService.listChannels(FULL_ACCESS, { refresh: true });
  const history = old.messageService.getRecentMessages('C1');
  const shared = reuse(old.cacheService, ['activity'], 60, () => new Promise(resolve => { finishReuse = resolve; }));

  await accounts.connect(second);
  const next = accounts.current;
  expect(next.channelService.peekChannelList()).toBeNull();
  expect(next.persistentCacheService.getStats()).toMatchObject({ totalChannels: 0, totalThreadDirs: 0 });
  directory(next, 'new');
  expect((await next.channelService.listMemberChannels()).channels[0].name).toBe('new');
  await next.channelService.listChannels(FULL_ACCESS);
  next.slackClient.getConversationHistory = jest.fn().mockResolvedValue({ messages: [{ ts: '1', text: 'new' }] });
  await next.messageService.getRecentMessages('C1');
  expect(next.slackClient.getConversationHistory).toHaveBeenCalledWith('C1', 5);
  next.persistentCacheService.appendThreadReplies('C1', '1', [{ ts: '2', text: 'new' }]);
  const fresh = reuse(next.cacheService, ['activity'], 60, async () => 'new');
  finishReuse('old');
  await expect(shared).rejects.toThrow('cache invalidated');
  expect((await fresh).value).toBe('new');
  finishList({ items: [{ id: 'C1', name: 'late' }] });
  await expect(list).rejects.toThrow('account unavailable');
  finishHistory({ messages: [{ ts: '3', text: 'late' }] });
  await expect(history).rejects.toThrow('account changed');
  expect(old.cacheService.getStats().keys).toBe(0);

  const restart = new AccountServices();
  await restart.connect(second);
  for (const services of [next, restart.current]) {
    const scoped = await services.channelService.listChannels(resolveAccess({ readChannels: ['C1'] }));
    expect(scoped.channels.map(ch => ch.name)).toEqual(['new']);
    expect((await services.channelService.listMemberChannels()).channels[0].name).toBe('new');
    expect(services.persistentCacheService.readLastMessages('C1', 10).map(m => m.text)).toEqual(['new']);
    expect(services.persistentCacheService.readThreadReplies('C1', '1').map(m => m.text)).toEqual(['new']);
  }
  await accounts.connect(first);
  expect(accounts.current.channelService.peekChannelList().channels[0].name).toBe('old');
  expect(accounts.current.persistentCacheService.readMeta('C1').lastTs).toBe('1');
});

test('ignores legacy files and snapshots without an account', async () => {
  const snapshot = JSON.stringify({ fetched_at: Date.now(), data: { channels: [{ id: 'C1' }] } });
  fs.writeFileSync(path.join(config.dataDir, 'channel-list.json'), snapshot);
  fs.mkdirSync(path.join(config.dataDir, 'channels'));
  fs.writeFileSync(path.join(config.dataDir, 'channels/C1.jsonl'), '{"ts":"1"}\n');
  const accounts = new AccountServices();
  await accounts.connect(first);
  const { channelService, persistentCacheService } = accounts.current;
  expect(persistentCacheService.readLastMessages('C1', 1)).toEqual([]);
  expect(channelService.peekChannelList()).toBeNull();
  fs.writeFileSync(channelService.listStore.file, snapshot);
  expect(channelService.peekChannelList()).toBeNull();
});

test('only the latest reload can publish and failed auth stays disconnected', async () => {
  const accounts = new AccountServices();
  let complete;
  const slow = accounts.connect(() => new Promise(resolve => { complete = resolve; }));
  await accounts.connect(first);
  complete({ teamId: 'T2', currentUserId: 'U2' });
  expect(await slow).toBe(false);
  expect(accounts.current.slackClient.teamId).toBe('T1');
  await expect(accounts.connect(() => Promise.reject(new Error('invalid')))).rejects.toThrow('invalid');
  expect(accounts.current.slackClient.isReady()).toBe(false);
  expect(accounts.current.persistentCacheService).toBeNull();
});

test('a pending Slack read cannot finish after a same-account reload', async () => {
  const accounts = new AccountServices();
  await accounts.connect(first);
  const slack = accounts.current.slackClient;
  let finish;
  slack.client.conversations = {
    info: () => new Promise(resolve => { finish = resolve; }),
  };
  const pending = slack.getChannelInfo('C1');
  await Promise.resolve();
  await accounts.connect(first);
  finish({ channel: { id: 'C1', name: 'old' } });
  await expect(pending).rejects.toThrow('account changed');
});

test('switching accounts discards names populated by profile reads', async () => {
  const accounts = new AccountServices();
  await accounts.connect(first);
  const old = accounts.current;
  old.slackClient.getUserInfo = async id => ({ id, name: 'old' });
  await old.userService.getUserProfile('U3');
  await accounts.connect(() => ({ teamId: 'T2', currentUserId: 'U2' }));
  const next = accounts.current;
  next.slackClient.getUserInfo = async id => ({ id, name: 'new' });
  expect(await next.messageService.getUserName('U3')).toBe('new');
  expect(old.cacheService.getStats().keys).toBe(0);
  next.cacheService.close();
});
