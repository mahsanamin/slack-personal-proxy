const config = require('../config');
const { CACHE_PREFIXES } = require('../utils/constants');

function cacheUserName(cache, userId, user, generation = cache.generation) {
  const name = user.profile?.display_name || user.name;
  if (userId && typeof name === 'string' && name) {
    if (generation === cache.generation) cache.set(CACHE_PREFIXES.USER_NAME + userId, name, config.cache.userNameTtl);
    return name;
  }
  return 'Unknown';
}

module.exports = cacheUserName;
