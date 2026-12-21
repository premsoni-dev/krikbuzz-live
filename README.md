# Krikbuzz Live

A real-time cricket match centre. A live scoreboard, a ball-by-ball feed, over predictions with a
leaderboard, fan chat with moderation, and "Ask the match", all driven by an always-live demo match
(`demo`) that a built-in ball simulator plays forever.

- **Server:** Node 20+, Express 5, `ws` (native WebSockets), PostgreSQL, optional Redis pub/sub.
- **Client:** plain HTML, CSS and JavaScript. Mobile-first, no build step.
- **AI:** any OpenAI-compatible provider (Groq, OpenRouter or Gemini). Every AI feature has a
  deterministic fallback, so the app works with no key set.

## Run it

Requires Node 20+ and PostgreSQL.

```bash
npm install
createdb krikbuzz
cp .env.example .env        # then edit DATABASE_URL and, optionally, the admin login
set -a; source .env; set +a # load the variables into your shell
npm start                   # http://localhost:3000
```

`.env.example` lists every variable. `.env` is gitignored and must never be committed.

Tables are created on boot. The `demo` match is seeded and the simulator starts automatically.
The architecture, data model and trade-offs are in [ARCHITECTURE.md](ARCHITECTURE.md).

## Test logins

No accounts are shipped. Two kinds exist:

- **Admin:** set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in your `.env`. The admin is created at boot
  and can start and pause the simulator.
- **Fans:** sign up from the app, or call `POST /api/auth/signup`.

The test suite creates its own fixture users in `TEST_DATABASE_URL`. Those credentials are
throwaway and are never valid on a deployed instance. Do not reuse them anywhere else.

## Feature status

| Area | Status |
| --- | --- |
| M1 Auth and roles (bearer tokens, server-side admin guard) | Done |
| M2 Sequenced feed, scorecard, overs (legal balls), run rate | Done |
| M3 Realtime fan-out and seq-based reconnect replay | Done. Load-tested with 50 clients. |
| M4 Predictions: locking, one per over, 10/3/0 scoring, live leaderboard | Done |
| M5 Fan chat: realtime, 5 per 10 s rate limit, AI moderation (422) | Done |
| M6a One line of AI commentary per ball, never blocking | Done. Template fallback when no LLM key. |
| M6b Ask the match, grounded, refuses what it can't answer | Done. Intent-based, number-checked. |
| M7 Responsive UI, loading/empty/error states, a11y basics | Done. Checked at 390 px and 1200 px. |
| G1 Scale across 2 instances with Redis pub/sub | Done. Smoke-tested. |
| G2 Innings summary with 3 highlights | Done |
| Bonus: push notifications, offline PWA, voice Ask | Not built |
| Public deployment (live link) | Not deployed |

## AI usage log

This project was built in a single Claude Code session, with Claude (Anthropic's model) writing
the code and the human directing scope and reviewing output.

| Date | Tool | Used for | Verification |
| --- | --- | --- | --- |
| 2026-12-21 | Claude (Claude Code) | Architecture, all server and client code, tests, these docs | 43 tests run against a real Postgres; load test; headless-browser renders |

Runtime AI in the product (optional, off unless a key is set): commentary, Ask phrasing, innings
highlights and chat moderation, via any OpenAI-compatible provider. Every LLM output is checked
against computed facts or rules before it is shown. See the Ask and Verification sections above.

### Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://localhost:5432/krikbuzz` | Postgres connection string. |
| `PORT` | `3000` | HTTP and WebSocket port. |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | unset | Creates or promotes an admin at boot. Signup never creates admins. |
| `BALL_INTERVAL_MS` | `3000` | Time between deliveries in the simulator. |
| `INNINGS_BREAK_MS` | `20000` | Break between innings. |
| `SIMULATOR_ENABLED` | `true` | Set `false` on every instance except one. |
| `REDIS_URL` | unset | Enables Redis pub/sub fan-out across instances (goal G1). |
| `LLM_PROVIDER` | auto | `groq`, `openrouter` or `gemini`. Auto-detected from whichever key is set. |
| `GROQ_API_KEY` / `OPENROUTER_API_KEY` / `GEMINI_API_KEY` | unset | Enables the LLM. Without a key, templates are used. |
| `LLM_MODEL`, `LLM_BASE_URL` | per provider | Override the model or endpoint. |
| `CHAT_MAX_PER_WINDOW`, `CHAT_WINDOW_MS` | `5`, `10000` | Chat rate limit. |

Tests need a separate database, set through `TEST_DATABASE_URL`. The suite drops and recreates its
schema, so never point it at real data.

```bash
TEST_DATABASE_URL=postgres://user:pass@localhost:5432/krikbuzz_test npm test
npm run loadtest -- --url http://localhost:3000 --clients 50 --seconds 20
```

## Contract

| Requirement | Endpoint |
| --- | --- |
| Health | `GET /api/health` → `{ "status": "ok" }` |
| Signup / login | `POST /api/auth/signup {email,password,name}`, `POST /api/auth/login {email,password}` → `{ token, user }`. Bearer auth. |
| Current user | `GET /api/auth/me` |
| Matches | `GET /api/matches`, `GET /api/matches/:id` |
| Balls since seq | `GET /api/matches/:id/balls?since=<seq>` → `{ balls: [...], hasMore }` |
| Live socket | `WS /ws?matchId=<id>&since=<seq>`. Every ball is `{ "type": "ball", "seq": n, ... }` |
| Predictions | `POST /api/matches/:id/predictions {innings, over, bucket}`, `bucket` is `0-5`, `6-10` or `11+` |
| Open slot and own picks | `GET /api/matches/:id/predictions` |
| Leaderboard | `GET /api/matches/:id/leaderboard` |
| Chat | `GET /api/matches/:id/chat?since=<id>`, `POST /api/matches/:id/chat {text}` |
| Ask the match | `POST /api/matches/:id/ask {question}` → `{ answer, refused, source }` |
| Simulator (admin) | `POST /api/matches/:id/simulate {action: "start" \| "stop"}` |
| Scoreboard and innings | `GET /api/matches/:id/scoreboard`, `GET /api/matches/:id/innings` |

Errors are `{ "error": "<code>", "message": "..." }`. The status codes used are 400 (validation),
401 (no or bad token), 403 (not admin), 404, 409 (duplicate prediction or email), 422 (chat
moderated), 423 (over locked or predictions closed) and 429 (rate limited, with `Retry-After`).

## How the requirements are met

### M1 Auth and roles
Passwords are hashed with scrypt and a per-user salt. Sessions are random 256-bit tokens stored
only as SHA-256 hashes, and they expire after 30 days. Roles are checked on the server:
`requireAdmin` guards the simulator, and signup always creates a `fan`.

### M2 Live feed and scorecard
Every delivery is a row in `balls` with a per-match `seq`, enforced by `UNIQUE (match_id, seq)`.
Overs count legal balls only, so wides and no-balls do not advance the over. Run rate is runs per
over of legal balls. The rules live in `src/scoring.js`, which is pure and unit tested.

### M3 Realtime and reconnect replay
- A ball is published as soon as it is committed. Fans receive it over one WebSocket per tab.
- A client reconnects with `since=<last seq>`. The server replays every later ball in order, in
  pages of 500, then sends `caught_up`.
- **Ordering during replay:** while the replay runs, live messages for that client are buffered.
  The buffer is flushed afterwards with duplicates removed by `seq`, so nothing is missed and
  nothing is repeated.
- The client backs off between 0.5 s and 10 s with jitter, and it always reconnects from its last
  seq.
- One serialised payload is shared by all sockets for each message, and slow consumers over 1 MB
  of buffered data are disconnected.
- With `REDIS_URL` set, instances publish to `match:<id>` and each instance fans out to its own
  sockets.

### M4 Predictions
- **Open slot:** the next over after the last delivered over. Predicting over *n* is possible
  until the first delivery of over *n* is stored. A wide counts as a delivery, so it locks the
  over.
- **Locking:** prediction writes and ball writes both take a row lock on the match
  (`withMatchLock`). A prediction is therefore either accepted before the over's first ball or
  rejected with 423, with no race window in between.
- **One per fan per over:** a unique index on `(match, user, innings, over)` gives 409 on a second
  attempt.
- **Scoring:** after the over's sixth legal ball, one `UPDATE` scores every open prediction for
  that over: 10 for the right bucket, 3 for an adjacent one, 0 otherwise. The total for an over
  includes extras. The leaderboard is then broadcast.

### M5 Fan chat
Messages are capped at 280 characters. The rate limit is 5 messages per 10 seconds per user, and it
runs *before* moderation, so a flood of blocked messages cannot run up model calls. Moderation
first applies a rule floor, which always blocks. It then asks the LLM for `ALLOW` or `BLOCK`. If the
LLM is down, moderation fails open on that check and the rule floor still applies. Blocked messages
return 422 and are never stored.

### M6 AI
**(a) Commentary.** Each ball is published first and commentary is generated afterwards, in the
background, so it never delays the feed. The model receives only the ball's fields. Its reply is
accepted only if every number in it also appears in those fields and it is short enough. Otherwise
the deterministic template is used.

**(b) Ask the match.** A question is routed to one of eight intents: top scorer, top bowler,
leaderboard, last ball, run rate, wickets, score and overs. Each intent reads a value computed from
stored rows. Anything that matches no intent gets a refusal. The model never answers from memory.
If an LLM is configured it may phrase the computed fact, but the reply must pass the same number
check and must not say `CANNOT_ANSWER`. Otherwise the template answer is returned.

### M7 Product quality
The UI has a loading state, an error state with retry, an empty state for each panel and a
"reconnecting in Ns" connection indicator. It uses semantic markup, labelled controls, a skip link,
visible focus rings, `aria-live` on the score, `aria-pressed` on picks and `role="alert"` on errors.
Layout is mobile-first and was checked at 390 px and 1200 px wide.

### G1 Scale-out
With `REDIS_URL` set, the hub publishes to Redis and subscribes to `match:*`. In a smoke test, two
instances shared one Redis. Only instance A ran the simulator, and 20 clients connected to instance B
received every ball, with p99 delivery at 6 ms.

### G2 Innings summary
When an innings ends (20 overs or 10 wickets), the server stores a summary with the total, the top
scorer, the top bowler and the biggest over. It also stores three highlight lines, which come from a
template or are phrased by the LLM and checked against the same facts. The client shows them in the
feed.

## Verification

- `npm test`: **43 tests, all passing.** These cover the scoring rules, the AI grounding checks, the
  moderation floor, and an integration run against the real server and database. The integration
  run covers auth and roles, the gapless seq, the replay and reconnect semantics, a live ball, the
  predictions (409, 423, scoring against the real over total), the rate limit, moderation, Ask
  answers and refusals, and a completed innings.
- Fan-out load test on one instance, 50 WebSocket clients for 12 s: **every ball reached every
  client, p50 3 ms, p99 4 ms, maximum 4 ms.** The target was under 1 s.
- Two-instance Redis smoke test: as described under G1.
- Headless Chrome rendered the live page at 390 px and 1200 px, with the score, feed, wicket, wide
  and boundary states all visible.

## Walkthrough notes

**How a reconnecting fan gets missed balls.** The client remembers the highest seq it has rendered.
On reconnect it opens `/ws?matchId=demo&since=<that seq>`. The server pages through
`balls WHERE seq > since` in order and sends each one, then `caught_up`. Live messages that arrive
during the replay are buffered and flushed afterwards, with any already-sent seq dropped. Since
balls are written under a lock and published only after commit, nothing can be skipped between the
replay query and the live stream.

**How the AI is stopped from inventing stats.** Three layers apply. First, the model never gets the
database: it only gets the facts a deterministic function computed. Second, any number in its reply
must appear in those facts, and a reply that fails is discarded in favour of the template. Third,
Ask has a closed set of intents, and a question that matches none of them is refused. The grounding
check is unit tested, including a case where a plausible but invented number is rejected.

**What breaks first at 100,000 fans.** Roughly in this order:
1. **Socket count per process.** Each socket costs memory and a file descriptor, so 100k fans need
   several instances, each with Redis fan-out. The fan-out and per-socket write loop are the next
   constraint, and they are CPU bound.
2. **The leaderboard broadcast.** Every settlement recomputes the full leaderboard and sends it to
   every socket. At this size it should become a top-N per shard or a delta feed. This is the first
   thing I would change.
3. **Settlement writes.** One `UPDATE` touches every open prediction for an over. With 100k rows it
   holds locks for a noticeable time. Batching by user range is the fix.
4. **Chat rate limiting is in memory.** It is per instance, so with N instances a user can send up
   to N times the limit. It needs Redis to be exact.
5. **The database.** The per-ball insert is cheap at one ball every 3 s. Replay is served from an
   index on `(match_id, seq)`, but a reconnect storm after a dropped connection would hit it hard.
   Read replicas or a cache for replay pages would be next.

## Known gaps and limits

- **Not deployed.** The 50-client check on a public link needs a hosted instance, which I have not
  created.
- **The LLM path is untested against a live provider.** The Groq, OpenRouter and Gemini clients use
  the OpenAI-compatible API and fall back on any error, but no key was available here. The
  template, grounding and fallback paths are covered by tests.
- **Name grounding is not checked.** The number check covers figures in model replies, but not
  whether a player's name in a reply is real. Names come from the same facts, so this is a
  prompt-level control, not a verified one.
- **Login is not rate limited,** and there is no account lockout.
- **Bonus features are not built:** push notifications for wickets, an offline PWA, and voice Ask.
- **Chat rate limit is per instance** (see the 100k notes above).
- **Simulator teams and players are fictional,** and the innings reset is a fixed 20-second break.
- **No commits have been made.** The repository was initialised for you to review and commit.
