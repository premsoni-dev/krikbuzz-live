import { pool, withMatchLock } from './db.js';
import { HttpError } from './errors.js';
import { publish } from './hub.js';
import {
  adjacentBuckets,
  bucketFor,
  OVERS_PER_INNINGS,
  POINTS_ADJACENT,
  POINTS_EXACT,
} from './scoring.js';
import { latestInnings } from './queries.js';

// The over that fans may predict right now, or null if predictions are closed.
// Rule: predict the next over. It locks the moment its first delivery is stored, and
// wides count as deliveries, so a wide opens the over rather than leaving it unlocked.
export async function openSlot(q, matchId) {
  const inn = await latestInnings(q, matchId);
  if (!inn) return null;
  if (inn.status === 'complete') return { innings: inn.innings + 1, over: 1, state: 'between_innings' };
  const { rows } = await q.query(
    'SELECT over FROM balls WHERE match_id = $1 AND innings = $2 ORDER BY seq DESC LIMIT 1',
    [matchId, inn.innings],
  );
  const over = (rows[0]?.over ?? 0) + 1;
  if (over > OVERS_PER_INNINGS) return null;
  return { innings: inn.innings, over, state: 'open' };
}

export async function submitPrediction(matchId, userId, { innings, over, bucket }) {
  try {
    return await withMatchLock(matchId, async (c) => {
      const slot = await openSlot(c, matchId);
      if (!slot) throw new HttpError(423, 'predictions_closed', 'Predictions are closed right now.');
      if (slot.innings !== innings || slot.over !== over) {
        throw new HttpError(
          423,
          'over_locked',
          `Over ${over} of innings ${innings} is locked. The open over is ${slot.over} of innings ${slot.innings}.`,
        );
      }
      const { rows } = await c.query(
        `INSERT INTO predictions (match_id, user_id, innings, over, bucket)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, match_id, innings, over, bucket, points, created_at`,
        [matchId, userId, innings, over, bucket],
      );
      return rows[0];
    });
  } catch (err) {
    if (err.code === '23505') {
      throw new HttpError(409, 'already_predicted', `You have already predicted over ${over} of innings ${innings}.`);
    }
    throw err;
  }
}

// Scores every open prediction for one over in a single UPDATE, then broadcasts the result.
export async function settleOver(matchId, innings, over) {
  const { rows: [{ runs }] } = await pool.query(
    `SELECT COALESCE(SUM(runs + extras), 0)::int AS runs
       FROM balls WHERE match_id = $1 AND innings = $2 AND over = $3`,
    [matchId, innings, over],
  );
  const bucket = bucketFor(runs);
  const { rowCount } = await pool.query(
    `UPDATE predictions
        SET points = CASE WHEN bucket = $4 THEN $5 WHEN bucket = ANY($6::text[]) THEN $7 ELSE 0 END,
            settled_at = now()
      WHERE match_id = $1 AND innings = $2 AND over = $3 AND settled_at IS NULL`,
    [matchId, innings, over, bucket, POINTS_EXACT, adjacentBuckets(bucket), POINTS_ADJACENT],
  );
  publish(matchId, { type: 'settled', matchId, innings, over, runs, bucket, predictionsScored: rowCount });
  publish(matchId, { type: 'leaderboard', matchId, rows: await leaderboard(matchId) });
  return { runs, bucket, scored: rowCount };
}

export async function leaderboard(matchId) {
  const { rows } = await pool.query(
    `SELECT u.id AS "userId", u.name,
            COALESCE(SUM(p.points), 0)::int AS points,
            COUNT(p.id)::int AS predictions,
            COUNT(p.id) FILTER (WHERE p.points = $2)::int AS exact
       FROM predictions p JOIN users u ON u.id = p.user_id
      WHERE p.match_id = $1
      GROUP BY u.id, u.name
      ORDER BY points DESC, u.name ASC
      LIMIT 100`,
    [matchId, POINTS_EXACT],
  );
  return rows;
}

export async function myPredictions(matchId, userId) {
  const { rows } = await pool.query(
    `SELECT innings, over, bucket, points, settled_at
       FROM predictions WHERE match_id = $1 AND user_id = $2
      ORDER BY innings DESC, over DESC LIMIT 50`,
    [matchId, userId],
  );
  return rows;
}
