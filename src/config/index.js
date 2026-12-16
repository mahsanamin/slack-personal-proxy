require('dotenv').config();

function parseBoolean(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') return defaultValue;
  return value === 'true' || value === '1';
}

function parseInt_(value, defaultValue) {
  const parsed = parseInt(value, 10);
  return isNaN(parsed) ? defaultValue : parsed;
}

function parseList(value) {
  if (!value || value.trim() === '') return [];
  return value.split(',').map(s => s.trim()).filter(Boolean);
}

const config = Object.freeze({
  port: parseInt_(process.env.PORT, 3000),
  nodeEnv: process.env.NODE_ENV || 'development',
  logLevel: process.env.LOG_LEVEL || 'info',

  // Slack credentials
  slack: Object.freeze({
    botToken: process.env.SLACK_BOT_TOKEN || '',
    cookie: process.env.SLACK_COOKIE || '',
    token: process.env.SLACK_TOKEN || '',
  }),

  // API security
  apiKey: process.env.API_KEY || '',

  // Writable data directory (the one writable mount in the read-only container).
  // Home for the dashboard's mutable state: apikeys.json, secrets.enc, dm-allowlist.json.
  dataDir: process.env.PERSISTENT_CACHE_DIR || 'data',

  // Management dashboard
  dashboard: Object.freeze({
    enabled: parseBoolean(process.env.ENABLE_DASHBOARD, true),
    user: process.env.DASHBOARD_USER || '',
    passwordHash: process.env.DASHBOARD_PASSWORD_HASH || '',
    // 32+ char passphrase; encrypts Slack tokens at rest. Empty = token-management disabled.
    masterKey: process.env.DASHBOARD_MASTER_KEY || '',
    sessionTtlMin: parseInt_(process.env.DASHBOARD_SESSION_TTL_MIN, 120),
    rememberDays: parseInt_(process.env.DASHBOARD_REMEMBER_DAYS, 30),
  }),

  // Rate limiting
  rateLimit: Object.freeze({
    windowMs: parseInt_(process.env.RATE_LIMIT_WINDOW_MS, 60000),
    // Generous default for a personal tool; <=0 disables limiting entirely.
    maxRequests: parseInt_(process.env.RATE_LIMIT_MAX_REQUESTS, 1000),
  }),

  // Slack API throttle (min ms between Slack API calls to avoid 429s)
  slackThrottleMs: parseInt_(process.env.SLACK_THROTTLE_MS, 100),

  // Longest an API read may run before it returns what it has (partial).
  requestBudgetMs: parseInt_(process.env.REQUEST_BUDGET_SECONDS, 20) * 1000,

  // Caching
  enableCaching: parseBoolean(process.env.ENABLE_CACHING, true),
  cache: Object.freeze({
    channelTtl: parseInt_(process.env.CHANNEL_CACHE_TTL_SECONDS, 300),
    // The full workspace channel list changes rarely and is costly to rebuild: 12 hours.
    channelListTtl: parseInt_(process.env.CHANNEL_LIST_TTL_SECONDS, 43200),
    userTtl: parseInt_(process.env.USER_CACHE_TTL_SECONDS, 300),
    // NodeCache treats zero as unlimited. Keep name-only entries bounded.
    userNameTtl: Math.min(3600, Math.max(1, parseInt_(process.env.USER_NAME_CACHE_TTL_SECONDS, 900))),
    threadTtl: parseInt_(process.env.THREAD_CACHE_TTL_SECONDS, 120),
    healthTtl: parseInt_(process.env.HEALTH_CACHE_TTL_SECONDS, 30),
    // How long mention/thread/activity answers are reused for the same question.
    activityTtl: parseInt_(process.env.ACTIVITY_CACHE_TTL_SECONDS, 45),
  }),

  // Pagination
  maxPaginationCalls: parseInt_(process.env.MAX_PAGINATION_CALLS, 10),
  // Channel and user directories need far more pages than messages do (200 per page).
  maxDirectoryPaginationCalls: parseInt_(process.env.MAX_DIRECTORY_PAGINATION_CALLS, 100),

  // Whitelist
  whitelist: Object.freeze({
    writeChannels: parseList(process.env.ALLOWED_WRITE_CHANNELS),
    dmUsers: parseList(process.env.ALLOWED_DM_USERS),
  }),

  // IP allowlist (CIDR ranges and single IPs)
  allowedIps: parseList(process.env.ALLOWED_IPS),

  // Write operations
  enableWriteOps: parseBoolean(process.env.ENABLE_WRITE_OPS, false),

  // Optional owner-approved DMs. Existing allowlist behavior is unchanged; this only
  // enables explicit, dashboard-reviewed requests from API-key clients.
  dmApprovals: Object.freeze({
    enabled: parseBoolean(process.env.ENABLE_DM_APPROVALS, true),
    requestTtlMin: parseInt_(process.env.DM_APPROVAL_TTL_MINUTES, 60),
    temporaryGrantMin: parseInt_(process.env.DM_TEMP_GRANT_MINUTES, 15),
    maxPending: parseInt_(process.env.DM_APPROVAL_MAX_PENDING, 100),
  }),

  // Swagger docs
  enableSwagger: parseBoolean(process.env.ENABLE_SWAGGER, true),

  // MCP server
  enableMcp: parseBoolean(process.env.ENABLE_MCP, false),

  // Persistent file-based cache
  persistentCache: Object.freeze({
    enabled: parseBoolean(process.env.ENABLE_PERSISTENT_CACHE, false),
    dataDir: process.env.PERSISTENT_CACHE_DIR || 'data',
    maxFetchOnSync: parseInt_(process.env.PERSISTENT_CACHE_MAX_FETCH, 200),
  }),

  // HTTPS
  enableHttps: parseBoolean(process.env.ENABLE_HTTPS, false),
  httpsKeyPath: process.env.HTTPS_KEY_PATH || '/app/certs/server.key',
  httpsCertPath: process.env.HTTPS_CERT_PATH || '/app/certs/server.cert',
});

module.exports = config;
