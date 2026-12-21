// "Ask the match". Questions are routed to a fixed set of intents. Each intent reads a fact
// that we computed from stored balls, predictions or innings rows. If no intent matches, we
// refuse. We never let a model answer from memory.
import { pool } from './db.js';
import { getMatch, latestInnings, allBalls, inningsBalls } from './queries.js';
import { OVERS_PER_INNINGS, summarizeInnings, topBatter, topBowler } from './scoring.js';
import { isGrounded, llmChat } from './ai.js';

const INTENTS = [
  { name: 'topBatter', re: /top (run )?scorer|highest (individual )?score|most runs|top batter|best batter/i },
  { name: 'topBowler', re: /top bowler|most wickets|best bowler|leading wicket/i },
  { name: 'leaderboard', re: /leaderboard|top fan|top predictor|best predictor|prediction leader/i },
  { name: 'lastBall', re: /last ball|latest ball|last delivery|just happened/i },
  { name: 'runRate', re: /run ?rate|\brr\b/i },
  { name: 'wickets', re: /wicket/i },
  { name: 'score', re: /score|total|how many runs|runs so far/i },
  { name: 'overs', re: /\bovers?\b/i },
];

export const REFUSAL =
  "I can't answer that from this match's data. You can ask about the score, wickets, run rate, " +
  'overs, top scorer, top bowler, last ball or the leaderboard.';

// Returns { facts, template } for the intent, or null when nothing matches.
async function factsFor(intent, matchId) {
  const match = await getMatch(matchId);
  const inn = await latestInnings(pool, matchId);
  const balls = await allBalls(pool, matchId);
  const current = inn ? await inningsBalls(pool, matchId, inn.innings) : [];
  const score = summarizeInnings(current);
  const battingTeam = inn?.batting_team ?? null;
  const base = { match: match?.title ?? matchId, innings: inn?.innings ?? null, battingTeam };

  switch (intent) {
    case 'topBatter': {
      const tb = topBatter(balls);
      if (!tb) return { facts: { ...base, topBatter: null }, template: 'No runs have been scored yet, so there is no top scorer.' };
      const facts = { ...base, topBatter: { name: tb.name, runs: tb.runs, ballsFaced: tb.ballsFaced } };
      return { facts, template: `Top scorer so far is ${tb.name} with ${tb.runs} runs off ${tb.ballsFaced} balls.` };
    }
    case 'topBowler': {
      const tb = topBowler(balls);
      if (!tb) return { facts: { ...base, topBowler: null }, template: 'No deliveries have been bowled yet.' };
      const facts = { ...base, topBowler: { name: tb.name, wickets: tb.wickets } };
      return { facts, template: `${tb.name} leads the wicket count with ${tb.wickets} wicket${tb.wickets === 1 ? '' : 's'}.` };
    }
    case 'leaderboard': {
      const { rows } = await pool.query(
        `SELECT u.name, COALESCE(SUM(p.points), 0)::int AS points, COUNT(p.id)::int AS predictions
           FROM predictions p JOIN users u ON u.id = p.user_id
          WHERE p.match_id = $1 GROUP BY u.id, u.name
          ORDER BY points DESC, u.name ASC LIMIT 1`,
        [matchId],
      );
      if (!rows[0]) return { facts: { ...base, leader: null }, template: 'No predictions have been made yet.' };
      const l = rows[0];
      const facts = { ...base, leader: { name: l.name, points: l.points, predictions: l.predictions } };
      return { facts, template: `${l.name} leads the fan leaderboard with ${l.points} points from ${l.predictions} predictions.` };
    }
    case 'lastBall': {
      const last = balls[balls.length - 1];
      if (!last) return { facts: { ...base, lastBall: null }, template: 'No deliveries have been bowled yet.' };
      const facts = {
        ...base,
        lastBall: { overLabel: last.overLabel, batter: last.batter, bowler: last.bowler, runs: last.runs, extras: last.extras, extraType: last.extraType, wicket: last.wicket, wicketKind: last.wicketKind },
      };
      const what = last.wicket
        ? `${last.batter} is out (${last.wicketKind}) to ${last.bowler}.`
        : last.extraType
          ? `${last.extraType} from ${last.bowler}.`
          : `${last.runs} run${last.runs === 1 ? '' : 's'} for ${last.batter} off ${last.bowler}.`;
      return { facts, template: `Last ball (${last.overLabel}): ${what}` };
    }
    case 'runRate': {
      const facts = { ...base, runs: score.runs, overs: score.overs, runRate: score.runRate };
      return { facts, template: `${battingTeam ?? 'The batting side'} run rate is ${score.runRate} after ${score.overs} overs.` };
    }
    case 'wickets': {
      const facts = { ...base, wickets: score.wickets };
      return { facts, template: `${score.wickets} wicket${score.wickets === 1 ? '' : 's'} down in innings ${inn?.innings ?? 1}.` };
    }
    case 'score': {
      const facts = { ...base, runs: score.runs, wickets: score.wickets, overs: score.overs, runRate: score.runRate };
      return { facts, template: `${battingTeam ?? 'The batting side'} are ${score.runs}/${score.wickets} after ${score.overs} overs.` };
    }
    case 'overs': {
      const facts = { ...base, overs: score.overs, maxOvers: OVERS_PER_INNINGS };
      return { facts, template: `${score.overs} overs bowled out of ${OVERS_PER_INNINGS} in this innings.` };
    }
    default:
      return null;
  }
}

const ASK_SYSTEM =
  'You answer questions about a cricket match. Use ONLY the facts in the JSON. ' +
  'Answer in one short sentence and use the numbers exactly as given. ' +
  'If the facts do not answer the question, reply with exactly: CANNOT_ANSWER';

// Returns { answer, refused, source } where source is 'template' or 'llm'.
export async function askMatch(matchId, question) {
  const intent = INTENTS.find((i) => i.re.test(question));
  if (!intent) return { answer: REFUSAL, refused: true, source: 'rules' };

  const got = await factsFor(intent.name, matchId);
  if (!got) return { answer: REFUSAL, refused: true, source: 'rules' };

  const phrased = await llmChat({
    system: ASK_SYSTEM,
    user: JSON.stringify({ question, facts: got.facts }),
    maxTokens: 100,
    timeoutMs: 3500,
  });
  if (phrased && !phrased.includes('CANNOT_ANSWER') && phrased.length <= 300 && isGrounded(phrased, got.facts)) {
    return { answer: phrased, refused: false, source: 'llm' };
  }
  return { answer: got.template, refused: false, source: 'template' };
}
