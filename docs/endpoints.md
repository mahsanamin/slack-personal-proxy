# API Endpoints

All `/api/*` routes require `X-API-Key` header. `/live`, `/ready`, `/health`, `/guide` and `/docs` are public (inside the IP allowlist).

Before polling anything, read the [consumer guide](../src/guide/consumer-guide.md) (also served at `/guide`): it lists which calls are cheap and which are heavy. Mention and activity answers are reused for 45 seconds and may come back `partial` after 20 seconds; see the `reused`, `age_seconds` and `partial` fields in `meta`.

## Channels

| Method | Path | Description | Query Params |
|--------|------|-------------|--------------|
| GET | `/api/channels` | List all channels | `?type=public_channel,private_channel` |
| GET | `/api/channels/:channelId/info` | Channel details | — |
| GET | `/api/channels/:channelId/recent-messages` | Recent messages with optional thread expansion | `?count=5&includeThreads=true&verbose=false` |
| GET | `/api/channels/:channelId/thread/:threadTs` | Thread replies by channel and timestamp | `?count=50&oldest=...&verbose=false` |

## Messages

| Method | Path | Description | Body |
|--------|------|-------------|------|
| POST | `/api/messages/:channelId/send` | Send message (write-gated) | `{ "text": "...", "thread_ts": "..." }` |
| POST | `/api/messages/dm/send` | Send DM by allowlisted `@username` or user ID | `{ "target": "@alice", "text": "...", "thread_ts": "..." }` |
| POST | `/api/messages/dm/request` | Queue an exact DM for owner approval | `{ "target": "@alice", "text": "..." }` |
| GET | `/api/messages/dm/requests/:requestId` | Check this API key's own approval request | — |
| GET | `/api/messages/:channelId/history` | Message history from channel/DM | `?count=100&oldest=...&latest=...&verbose=false` |
| DELETE | `/api/messages/:channelId/:messageTs` | Delete a message (write-gated) | — |

## Conversations

| Method | Path | Description | Query Params |
|--------|------|-------------|--------------|
| GET | `/api/conversations/permalink` | Thread by Slack permalink URL | `?url=https://...slack.com/archives/C.../p...&verbose=false` |
| GET | `/api/conversations/:channelId/thread/:threadTs` | Full thread (parent + all replies) | `?verbose=false` |
| GET | `/api/conversations/:channelId/context` | Messages around a target timestamp | `?messageTs=...&before=5&after=5&verbose=false` |

## Search

| Method | Path | Description | Query Params |
|--------|------|-------------|--------------|
| GET | `/api/search/messages` | Global message search with thread context | `?query=...&count=10&includeThreads=true&sortOrder=timestamp&verbose=false` |

## Mentions

| Method | Path | Description | Query Params |
|--------|------|-------------|--------------|
| GET | `/api/mentions/all` | All @mentions of current user | `?count=20&includeThreads=true&verbose=false` |
| GET | `/api/mentions/threads` | Mentions with full thread context | `?count=20&verbose=false` |
| GET | `/api/mentions/by-channel/:channelId` | Mentions in a specific channel | `?count=20&includeThreads=true&verbose=false` |

## Activity

| Method | Path | Description | Query Params |
|--------|------|-------------|--------------|
| GET | `/api/activity/threads-im-in` | Threads you replied to (with new-reply tracking) | `?count=20&verbose=false` |
| GET | `/api/activity/my-threads` | Threads you started | `?count=20&includeReplies=true&verbose=false` |

## Users

| Method | Path | Description | Query Params |
|--------|------|-------------|--------------|
| GET | `/api/users` | List workspace users | `?includeDeleted=false&includeBots=false` |
| GET | `/api/users/by-email` | Look up a user by email, returns DM channel ID | `?email=alice@example.com` |
| GET | `/api/users/:userId/profile` | User profile details | — |

## Admin

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/admin/whitelist-status` | Current whitelist configuration |
| GET | `/api/admin/cache-stats` | Memory and persistent cache statistics |

The cache stats response includes `memory_cache.by_method` for the current Slack
connection. Counters survive a cache flush and reset on reconnect or restart.
The original NodeCache counters still count raw lookups, including internal scans.

- `hits` counts served results, including saved directory snapshots. `misses` counts
  loads started, including forced reads. `shared_loads` counts readers joining
  a pending load. A stale hit can also start a background refresh.
- `hit_age_ms_total` divided by hits gives mean age. `hit_age_ms_max` is the oldest
  hit. `evictions` includes expiry, explicit deletion and flush.
- `queued_calls` counts dispatched attempts including retries. Divide
  `queue_wait_ms_total` by that count for mean wait. `queue_wait_ms_max` includes
  time behind earlier calls and throttle delays, excluding the attempt itself.

Activity, mentions and dashboard summaries count under `search.messages`.
A hit can avoid several pages or enrichment calls, so these counts measure
logical reads. Persistent message sync still contacts Slack and has separate stats.

For `conversations.history`, compare `repeat_pages` with successful `history_pages`.
This estimates potential reuse for identical page parameters within five seconds
of completion, tracking at most 256 digests per connection. It excludes single-message
lookups. History always goes upstream so new messages and edits stay visible.

## Auth

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/auth/test` | Validate credentials and show workspace plus current API-key metadata |

## Dashboard

Web console at `/dashboard` (static SPA). Auth is a **session cookie** (username + password
login), NOT the `X-API-Key` header. Enable with `ENABLE_DASHBOARD=true` and set
`DASHBOARD_USER` / `DASHBOARD_PASSWORD_HASH` (via `npm run set-dashboard-password`).
All routes are still behind the global IP allowlist.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/dashboard/` | none | SPA shell (HTML/JS/CSS) |
| GET | `/dashboard/api/bootstrap` | none | Whether dashboard login is configured |
| POST | `/dashboard/login` | none | Log in, sets session cookie |
| POST | `/dashboard/logout` | session | Clear session |
| GET | `/dashboard/api/status` | session | First-run flag + security/exposure panel |
| POST | `/dashboard/api/setup/test` | session | `auth.test` provided Slack creds (no save) |
| POST | `/dashboard/api/setup/slack` | session | Test then store Slack creds (encrypted), hot-reload |
| GET | `/dashboard/api/keys` | session | List API keys (metadata only) |
| POST | `/dashboard/api/keys` | session | Create a key (secret shown once). Body: `label`, `access` (`read` default or `read_write`), `channels` (`"all"` or a non-empty list of channel IDs) |
| PATCH | `/dashboard/api/keys/:id` | session | Change an existing key's scope. The secret stays the same. Body: `access` (required, `read` or `read_write`), `channels` (`"all"` or a non-empty list of conversation IDs) |
| GET | `/dashboard/api/channels` | session | Channels and group DMs to choose from when creating or editing a key. Group DMs have `is_group_dm: true` and a readable `label`. One-to-one DMs are not listed |
| DELETE | `/dashboard/api/keys/:id` | session | Revoke a key |
| GET | `/dashboard/api/dm-allowlist` | session | List DM-allowed users |
| GET | `/dashboard/slackp` | none | Download the dependency-free `slackp` CLI (still IP-allowlisted) |
| POST | `/dashboard/api/dm-allowlist` | session | Add a user (by @name / email / U-id / D-id), hot-reload |
| DELETE | `/dashboard/api/dm-allowlist/:id` | session | Remove a user |
| GET | `/dashboard/api/dm-approvals` | session | List encrypted DM requests and temporary grants |
| POST | `/dashboard/api/dm-approvals/:id/decision` | session | Send once, grant temporarily/permanently, or reject |
| GET | `/dashboard/api/summary` | session | Aggregated mentions + threads for the landing view |

## System

| Method | Path | Description |
|--------|------|-------------|
| GET | `/live` | Container liveness. Returns 200 without calling Slack. |
| GET | `/ready` | Returns 200 when Slack authentication succeeds and 503 otherwise. |
| GET | `/health` | Same body as `/ready`, always HTTP 200 for `slackp health`. |
| GET | `/docs` | Swagger UI (no auth, toggleable via `ENABLE_SWAGGER`) |
| GET | `/docs.json` | Raw OpenAPI spec |

## Response Format

All success responses:
```json
{
  "success": true,
  "data": { },
  "meta": { "timestamp": "...", "api_calls_made": 3, "cached": false }
}
```

All error responses:
```json
{
  "success": false,
  "error": { "code": "ERROR_CODE", "message": "...", "details": {} }
}
```

### Diagnosing authentication

Run `slackp health` to see `ready`, `slack_auth` and the UTC time Slack was checked
(`checked_at`). The response time (`timestamp`) updates even on cache hits.
A failed check reports `degraded` and expires within five seconds. Successful
checks expire within 30 seconds. The next request checks Slack again.

Run `slackp status` to check the configured client key and then Slack.
HTTP 401 with `INVALID_API_KEY` means the proxy rejected the client key before
checking Slack. The owner manages that key in Dashboard → API Keys.
