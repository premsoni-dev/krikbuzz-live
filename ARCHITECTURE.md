# Architecture

## Overview

```mermaid
flowchart LR
  subgraph Browser
    UI[Mobile-first client<br/>public/app.js]
  end
  subgraph Server["Node process (one or more)"]
    API[Express 5 REST API<br/>src/app.js]
    HUB[WebSocket hub<br/>src/hub.js]
    SIM[Ball simulator<br/>src/simulator.js]
    AI[AI layer<br/>src/ai.js, src/ask.js]
    PRED[Predictions + settlement<br/>src/predictions.js]
    CHAT[Chat + rate limit + moderation<br/>src/chat.js]
  end
  PG[(PostgreSQL)]
  RD[(Redis pub/sub<br/>optional)]
  LLM[OpenAI-compatible LLM<br/>Groq / OpenRouter / Gemini<br/>optional]

  UI -- REST --> API
  UI -- WebSocket /ws --> HUB
  API --> PG
  SIM -- "insert ball (row lock)" --> PG
  SIM --> PRED
  SIM -- publish --> HUB
  PRED --> PG
  PRED -- publish --> HUB
  CHAT --> PG
  CHAT -- publish --> HUB
  AI -. grounded facts only .-> LLM
  SIM -. commentary .-> AI
  HUB <-- "match:* channel" --> RD
```

One Node process runs the API, the WebSocket hub and, optionally, the simulator. Postgres is the
source of truth. Every fan-visible event is written before it is published. With `REDIS_URL` set,
the hub publishes to Redis and every instance fans out to its own sockets. Only instances with
`SIMULATOR_ENABLED=true` write balls.

## Data model

| Table | Key | Purpose |
| --- | --- | --- |
| `users` | `id`, unique `email` | Accounts. `role` is `fan` or `admin`. |
| `sessions` | `token_hash` | Bearer sessions. Only SHA-256 of the token is stored. |
| `matches` | `id` (text) | Match metadata. `demo` is seeded at boot. |
| `innings` | `(match_id, innings)` | Batting and bowling teams, status `live`/`complete`, JSON summary. |
| `balls` | `(match_id, seq)` unique, `(match_id, innings, seq)` index | One row per delivery: over, ball_in_over, `legal`, runs, extras, extra_type, wicket, batter, bowler, commentary. |
| `predictions` | `(match_id, user_id, innings, over)` unique | One pick per fan per over. `points` and `settled_at` set on settlement. |
| `chat_messages` | `(match_id, id)` index | Moderated fan chat. |

Derived values (scorecard, run rate, top batter, leaderboard, biggest over) are computed from these
rows by pure functions in `src/scoring.js`. They are not stored, so they cannot drift from the balls.

## Key flows

**Ball delivery.** The simulator takes a row lock on the match, inserts the next ball with
`seq = max(seq)+1`, and commits. It then publishes the ball to the hub. Commentary is generated in
the background and published as a separate `commentary` message keyed by `seq`. If the ball
completes an over, the simulator settles that over's predictions. If it completes the innings, it
writes the summary and publishes `innings_end`.

**Reconnect.** A client sends `since=<last seq>`. The hub pages through `balls WHERE seq > since`
in order and sends each one. Live messages arriving during the replay go to a per-client buffer.
After the replay, the buffer is flushed with duplicate balls dropped by `seq`, and then
`caught_up` is sent.

**Prediction lock.** Predictions and ball inserts take the same match row lock. The open over is
always "last delivered over + 1". A prediction is accepted only if it names that over and the
over has no deliveries yet. Otherwise it gets 423.

**Settlement.** One `UPDATE` scores every open prediction for the over (10 exact, 3 adjacent, 0
otherwise), then the leaderboard is recomputed and broadcast.

**Ask the match.** The question is matched against a fixed set of intents. Each intent reads
values computed from stored rows. If no intent matches, the request is refused. An LLM may phrase
a computed fact, but its reply must pass a number check against those facts.

## Trade-offs

- **One Postgres, not a stream store.** Balls are low-volume (one per 3 s), so a relational table
  with a unique `(match_id, seq)` gives ordering, replay and integrity with little code. At much
  higher volume I would move the write path to a log (Kafka or Redis Streams) and keep Postgres as
  the read model.
- **Row lock per match instead of a serialisable transaction.** Locking the match row serialises
  ball inserts and prediction inserts for that match. That is cheap at this rate, and it makes the
  lock rule easy to reason about. The cost is that all writes for a match share one lock, which
  would become a bottleneck with many matches sharing an instance.
- **Derived values are computed on read.** Scorecards and top-scorer stats scan the innings'
  balls. For a 120-ball innings this costs nothing. At scale I would cache the scorecard per innings
  and update it incrementally on each insert.
- **WebSocket fan-out with Redis pub/sub, not per-client queues.** Every message is serialised once
  and written to each socket. Slow consumers are disconnected rather than buffered without limit.
  This keeps memory bounded. A client that falls behind must reconnect and replay, and the replay
  path is what makes that safe.
- **Leaderboard broadcast to everyone.** Simple and correct at small sizes. At 100k fans, a
  full-leaderboard message to every socket is the first thing to replace with top-N per shard or
  deltas.
- **Chat rate limit is in memory.** It is per instance, so N instances allow up to N times the
  limit. Exact limiting would need Redis.
- **Moderation fails open on the LLM check.** If the model is unavailable, the rule floor still
  blocks abusive terms, but messages that only an LLM would catch get through. Failing closed would
  silence chat whenever the model is down.
- **Grounding by number check, not by name check.** The reply's numbers must match the facts, but
  names in a reply are not verified. Names come from the same facts, so the risk is small, but it
  is a prompt-level control.
- **No framework on the client.** Plain DOM keeps the bundle at zero build steps and makes the
  rendering logic easy to read. A framework would make the feed and predictions panels easier to
  grow.
