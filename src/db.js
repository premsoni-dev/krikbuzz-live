import pg from 'pg';

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://localhost:5432/krikbuzz',
  max: Number(process.env.PG_POOL_MAX ?? 10),
});

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS matches (
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  team_a     TEXT NOT NULL,
  team_b     TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS innings (
  match_id      TEXT NOT NULL REFERENCES matches(id),
  innings       INT  NOT NULL,
  batting_team  TEXT NOT NULL,
  bowling_team  TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('live', 'complete')),
  summary       JSONB,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at      TIMESTAMPTZ,
  PRIMARY KEY (match_id, innings)
);

-- One row per delivery. seq is the per-match sequence number clients resume from.
CREATE TABLE IF NOT EXISTS balls (
  id           BIGSERIAL PRIMARY KEY,
  match_id     TEXT NOT NULL REFERENCES matches(id),
  seq          INT  NOT NULL,
  innings      INT  NOT NULL,
  over         INT  NOT NULL,
  ball_in_over INT  NOT NULL,
  legal        BOOLEAN NOT NULL,
  runs         INT  NOT NULL,           -- runs off the bat
  extras       INT  NOT NULL DEFAULT 0, -- wides and no-balls
  extra_type   TEXT CHECK (extra_type IN ('wide', 'noball')),
  wicket       BOOLEAN NOT NULL DEFAULT false,
  wicket_kind  TEXT,
  batter       TEXT NOT NULL,
  bowler       TEXT NOT NULL,
  commentary   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (match_id, seq)
);
CREATE INDEX IF NOT EXISTS balls_innings_idx ON balls (match_id, innings, seq);

CREATE TABLE IF NOT EXISTS predictions (
  id          BIGSERIAL PRIMARY KEY,
  match_id    TEXT NOT NULL REFERENCES matches(id),
  user_id     INT  NOT NULL REFERENCES users(id),
  innings     INT  NOT NULL,
  over        INT  NOT NULL,
  bucket      TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
  points      INT,
  settled_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (match_id, user_id, innings, over)   -- one prediction per fan per over
);
CREATE INDEX IF NOT EXISTS predictions_settle_idx ON predictions (match_id, innings, over) WHERE settled_at IS NULL;

CREATE TABLE IF NOT EXISTS chat_messages (
  id         BIGSERIAL PRIMARY KEY,
  match_id   TEXT NOT NULL REFERENCES matches(id),
  user_id    INT  NOT NULL REFERENCES users(id),
  user_name  TEXT NOT NULL,
  text       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_match_idx ON chat_messages (match_id, id);
`;

export async function migrate() {
  await pool.query(SCHEMA);
}

// Runs fn inside a transaction that holds a row lock on the match. Ball inserts and
// prediction inserts both take this lock, so a prediction is either accepted before the
// over's first ball is stored or rejected after it. There is no window in between.
export async function withMatchLock(matchId, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function ensureMatch({ id, title, teamA, teamB }) {
  await pool.query(
    `INSERT INTO matches (id, title, team_a, team_b) VALUES ($1, $2, $3, $4)
     ON CONFLICT (id) DO NOTHING`,
    [id, title, teamA, teamB],
  );
}
