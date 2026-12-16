const CacheService = require('../../../src/services/cacheService');
const UserService = require('../../../src/services/userService');
const MessageService = require('../../../src/services/messageService');
const { CACHE_PREFIXES } = require('../../../src/utils/constants');

jest.mock('../../../src/config', () => ({
  enableCaching: true,
  cache: { userTtl: 300, userNameTtl: 900 },
}));
jest.mock('../../../src/utils/logger', () => ({ info: jest.fn(), error: jest.fn() }));

const profile = (id, display_name) => ({
  id, name: 'handle', profile: { display_name, email: 'private@example.org' },
});
let cache, users, messages, slack, pagination;

beforeEach(() => {
  jest.useFakeTimers();
  cache = new CacheService();
  slack = { getUserInfo: jest.fn(async id => profile(id, 'Original')) };
  pagination = { fetchAllUsers: jest.fn() };
  users = new UserService(slack, cache, pagination);
  messages = new MessageService(slack, cache);
});

afterEach(() => {
  cache.close();
  jest.useRealTimers();
});

test('ten profile reads cover both passes of a six-minute name sync', async () => {
  const ids = Array.from({ length: 10 }, (_, i) => 'U' + i);
  for (const id of ids) {
    await users.getUserProfile(id);
    expect(await messages.getUserName(id)).toBe('Original');
  }
  jest.advanceTimersByTime(360000);
  for (const id of ids) expect(await messages.getUserName(id)).toBe('Original');
  expect(slack.getUserInfo).toHaveBeenCalledTimes(10);
  expect(cache.getStats().by_method['users.info']).toMatchObject({ hits: 20, misses: 10 });
});

test('a fresh profile replaces a longer-lived name, including a cleared display name', async () => {
  await users.getUserProfile('U1');
  jest.advanceTimersByTime(301000);
  slack.getUserInfo.mockResolvedValueOnce(profile('U1', ''));
  await users.getUserProfile('U1');
  expect(await messages.getUserName('U1')).toBe('handle');
  expect(slack.getUserInfo).toHaveBeenCalledTimes(2);
});

test('name hits do not extend expiry or populate full profiles', async () => {
  await users.getUserProfile('U1');
  jest.advanceTimersByTime(899000);
  expect(await messages.getUserName('U1')).toBe('Original');
  jest.advanceTimersByTime(2000);
  slack.getUserInfo.mockResolvedValueOnce(profile('U1', 'Updated'));
  expect(await messages.getUserName('U1')).toBe('Updated');
  expect(cache.keys()).toEqual([CACHE_PREFIXES.USER_NAME + 'U1']);
  expect(cache.get(CACHE_PREFIXES.USER_NAME + 'U1')).toBe('Updated');
  expect(slack.getUserInfo).toHaveBeenCalledTimes(2);
});

test('only returned directory entries and successful email reads seed names', async () => {
  pagination.fetchAllUsers.mockResolvedValue({
    items: [profile('U1', 'First'), { ...profile('U2', 'Hidden'), deleted: true }],
  });
  await users.listUsers();
  expect(cache.has(CACHE_PREFIXES.USER_NAME + 'U2')).toBe(false);
  slack.lookupUserByEmail = jest.fn(async () => profile('U1', 'New'));
  slack.openDmChannel = jest.fn(async () => ({ id: 'D1' }));
  expect(await messages.getUserName('U1')).toBe('First');
  await users.getUserByEmail('private@example.org');
  await users.listUsers();
  expect(await messages.getUserName('U1')).toBe('New');
  expect(slack.getUserInfo).not.toHaveBeenCalled();
});

test('disabled caching leaves sequential reads independent', async () => {
  cache.enabled = false;
  await users.getUserProfile('U1');
  await messages.getUserName('U1');
  await messages.getUserName('U1');
  expect(slack.getUserInfo).toHaveBeenCalledTimes(3);
  expect(cache.getStats().keys).toBe(0);
});

test('a flush invalidates outstanding profile writes', async () => {
  const read = users.getUserProfile('U1');
  cache.flush();
  await read;
  expect(cache.keys()).toEqual([]);
});
