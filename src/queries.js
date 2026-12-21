// Read helpers shared by the API, the simulator and the Ask engine.
import { pool } from './db.js';
import { ballDto, summarizeInnings } from './scoring.js';

export async function latestInnings(q, matchId) {
  const { rows } = await q.query(
    'SELECT * FROM innings WHERE match_id = $1 ORDER BY innings DESC LIMIT 1',
    [matchId],
  );
  return rows[0] ?? null;
}

export async function inningsBalls(q, matchId, innings) {
  const { rows } = await q.query(
    'SELECT * FROM balls WHERE match_id = $1 AND innings = $2 ORDER BY seq',
    [matchId, innings],
  );
  return rows.map(ballDto);
}

export async function allBalls(q, matchId) {
  const { rows } = await q.query('SELECT * FROM balls WHERE match_id = $1 ORDER BY seq', [matchId]);
  return rows.map(ballDto);
}

export async function getMatch(matchId) {
  const { rows } = await pool.query('SELECT * FROM matches WHERE id = $1', [matchId]);
  return rows[0] ?? null;
}

export async function currentScore(matchId, innings) {
  return summarizeInnings(await inningsBalls(pool, matchId, innings));
}
