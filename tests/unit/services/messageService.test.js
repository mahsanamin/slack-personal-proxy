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
