const { Router } = require('express');
const config = require('../config');
const { CACHE_PREFIXES } = require('../utils/constants');

const router = Router();

router.get('/live', (_req, res) => {
  res.set('Cache-Control', 'no-store').json({ status: 'alive', uptime: Math.floor(process.uptime()) });
});

async function checkSlack({ cacheService, slackClient }) {
  const cached = cacheService.get(CACHE_PREFIXES.HEALTH);
  cacheService.recordRead?.(CACHE_PREFIXES.HEALTH, cached ? 'hits' : 'misses');
  if (cached) return cached;

  let auth;
  try {
    auth = await slackClient.authTest();
  } catch {
    // Public probes must never include Slack error details or credentials.
  }
  const ready = Boolean(auth && auth.ok !== false);
  const result = {
    ready,
    slack_auth: ready ? 'valid' : 'error',
    slack_team: ready ? auth.team : 'unknown',
    checked_at: new Date(Date.now()).toISOString(),
  };
  // Bound stale results even for older installations configured for 300s.
  const ttl = Math.min(config.cache.healthTtl, ready ? 30 : 5);
  if (ttl > 0) cacheService.set(CACHE_PREFIXES.HEALTH, result, ttl);
  return result;
}

async function health(req, res, next) {
  try {
    const slack = await checkSlack(req.services);
    if (req.route.path === '/ready' && !slack.ready) res.status(503);
    res.set('Cache-Control', 'no-store').json({
      status: slack.ready ? 'healthy' : 'degraded',
      ...slack,
      uptime: Math.floor(process.uptime()),
      cache_status: config.enableCaching ? 'operational' : 'disabled',
      memory_usage_mb: Math.round(process.memoryUsage().rss / 1024 / 1024 * 10) / 10,
      timestamp: new Date(Date.now()).toISOString(),
    });
  } catch (err) {
    next(err);
  }
}

router.get('/health', health);
router.get('/ready', health);

module.exports = router;
