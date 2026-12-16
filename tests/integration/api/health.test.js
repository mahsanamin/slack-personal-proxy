const request = require('supertest');
const express = require('express');

// Mock Slack WebClient before requiring server modules
jest.mock('@slack/web-api', () => ({
  WebClient: jest.fn().mockImplementation(() => ({
    auth: {
      test: jest.fn().mockResolvedValue({
        ok: true,
        user_id: 'U12345',
        user: 'testuser',
        team_id: 'T12345',
        team: 'TestTeam',
      }),
    },
  })),
}));

jest.mock('../../../src/config', () => ({
  port: 3999,
  nodeEnv: 'test',
  logLevel: 'error',
  slack: { botToken: 'fixture', cookie: '', token: '' },
  apiKey: 'test-api-key',
  rateLimit: { windowMs: 60000, maxRequests: 100 },
  enableCaching: true,
  cache: { channelTtl: 300, userTtl: 300, threadTtl: 120, healthTtl: 300 },
  maxPaginationCalls: 10,
  whitelist: { readChannels: [], writeChannels: [], dmChannels: [], dmUsers: [] },
  enableWriteOps: false,
}));

jest.mock('../../../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const helmet = require('helmet');
const { formatErrorResponse } = require('../../../src/utils/helpers');
const { ERROR_CODES } = require('../../../src/utils/constants');
const authMiddleware = require('../../../src/middleware/auth');
const errorHandler = require('../../../src/middleware/errorHandler');
const apiRoutes = require('../../../src/routes');

const SlackClient = require('../../../src/clients/slackClient');
const CacheService = require('../../../src/services/cacheService');
const PaginationService = require('../../../src/services/paginationService');
const WhitelistService = require('../../../src/services/whitelistService');
const ChannelService = require('../../../src/services/channelService');
const MessageService = require('../../../src/services/messageService');
const UserService = require('../../../src/services/userService');
const SearchService = require('../../../src/services/searchService');

async function buildApp() {
  const app = express();
  app.use(helmet());
  app.use(express.json());

  const slackClient = new SlackClient();
  await slackClient.initialize();

  const cacheService = new CacheService();
  const paginationService = new PaginationService();
  const whitelistService = new WhitelistService(slackClient, paginationService);
  await whitelistService.initialize();

  const channelService = new ChannelService(slackClient, cacheService, paginationService, whitelistService);
  const messageService = new MessageService(slackClient, cacheService, paginationService, whitelistService);
  const userService = new UserService(slackClient, cacheService, paginationService);
  const searchService = new SearchService(slackClient, cacheService, messageService, whitelistService);

  const services = {
    slackClient, cacheService, paginationService, whitelistService,
    channelService, messageService, userService, searchService,
  };

  app.use((req, _res, next) => {
    req.services = services;
    next();
  });

  app.locals.services = services;
  app.use(require('../../../src/routes/health'));

  app.use('/api', authMiddleware, apiRoutes);

  app.use((_req, res) => {
    res.status(404).json(formatErrorResponse(ERROR_CODES.NOT_FOUND));
  });
  app.use(errorHandler);

  return app;
}

describe('Health endpoint', () => {
  let app;

  beforeAll(async () => {
    app = await buildApp();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    app.locals.services.cacheService.close();
  });

  test('liveness bypasses Slack and readiness recovers on the same app', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    const auth = jest.spyOn(app.locals.services.slackClient, 'authTest')
      .mockResolvedValueOnce({ ok: true, team: 'TestTeam' })
      .mockRejectedValueOnce(new Error('token_revoked'))
      .mockResolvedValueOnce({ ok: true, team: 'TestTeam' });

    await request(app).get('/live').expect(200);
    expect(auth).not.toHaveBeenCalled();
    await request(app).get('/ready').expect(200);
    now.mockReturnValue(Date.now() + 30001);
    const revoked = await request(app).get('/ready').expect(503);
    expect(revoked.body).toMatchObject({ status: 'degraded', ready: false, slack_auth: 'error' });
    expect(revoked.text).not.toContain('token_revoked');
    await request(app).get('/live').expect(200);
    now.mockReturnValue(Date.now() + 4000);
    const cached = await request(app).get('/health').expect(200);
    expect(cached.body.checked_at).toEqual(revoked.body.checked_at);
    expect(Date.parse(cached.body.timestamp) - Date.parse(cached.body.checked_at)).toBe(4000);
    expect(cached.body.ready).toBe(false);
    expect(auth).toHaveBeenCalledTimes(2);

    now.mockReturnValue(Date.now() + 1001);
    const recovered = await request(app).get('/ready').expect(200);
    expect(recovered.body).toMatchObject({ ready: true, slack_auth: 'valid' });
    expect(Date.parse(recovered.body.checked_at)).toBe(Date.now());
    expect(auth).toHaveBeenCalledTimes(3);
  });

  test('a rejected client key leaves Slack readiness unchanged', async () => {
    const auth = jest.spyOn(app.locals.services.slackClient, 'authTest');
    const bad = await request(app).get('/api/auth/test').set('X-API-Key', 'wrong').expect(401);
    expect(bad.body.error.code).toBe('INVALID_API_KEY');
    expect(auth).not.toHaveBeenCalled();
    const ready = await request(app).get('/ready').expect(200);
    expect(ready.body.ready).toBe(true);
    expect(new Date(ready.body.checked_at).toISOString()).toBe(ready.body.checked_at);
  });

  test('GET /health returns healthy status', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('healthy');
    expect(res.body.slack_auth).toBe('valid');
    expect(res.body.slack_team).toBe('TestTeam');
  });

  test('GET /health does not require auth', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
  });
});

describe('API auth', () => {
  let app;

  beforeAll(async () => {
    app = await buildApp();
  });

  test('GET /api/auth/test without key returns 401', async () => {
    const res = await request(app).get('/api/auth/test');
    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });

  test('GET /api/auth/test with wrong key returns 401', async () => {
    const res = await request(app)
      .get('/api/auth/test')
      .set('X-API-Key', 'wrong-key');
    expect(res.status).toBe(401);
  });

  test('GET /api/auth/test with correct key succeeds', async () => {
    const res = await request(app)
      .get('/api/auth/test')
      .set('X-API-Key', 'test-api-key');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.user_id).toBe('U12345');
    expect(res.body.data.auth_method).toBe('bot_token');
    expect(res.body.data.api_key).toEqual({
      id: 'legacy-env',
      label: 'Legacy .env key',
      legacy: true,
    });
  });

  test('GET /api/nonexistent returns 404', async () => {
    const res = await request(app)
      .get('/api/nonexistent')
      .set('X-API-Key', 'test-api-key');
    expect(res.status).toBe(404);
  });
});
