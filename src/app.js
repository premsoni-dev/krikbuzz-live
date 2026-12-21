import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './db.js';
import { HttpError } from './errors.js';
import { login, publicUser, requireAdmin, requireAuth, signup } from './auth.js';
import { askMatch } from './ask.js';
import { postChat, recentChat, takeToken } from './chat.js';
import { leaderboard, myPredictions, openSlot, submitPrediction } from './predictions.js';
import { getMatch, inningsBalls, latestInnings } from './queries.js';
import { ballDto, BUCKETS, OVERS_PER_INNINGS, summarizeInnings } from './scoring.js';
import { isRunning, startSimulator, stopSimulator } from './simulator.js';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');

// Load :id into req.match or return 404.
async function loadMatch(req, _res, next) {
  try {
    const m = await getMatch(req.params.id);
    if (!m) throw new HttpError(404, 'match_not_found', 'No match with that id.');
    req.match = m;
    next();
  } catch (err) {
    next(err);
  }
}

function parseSince(raw) {
  const n = Number(raw ?? 0);
  if (!Number.isInteger(n) || n < 0) throw new HttpError(400, 'invalid_since', '`since` must be a whole number, 0 or more.');
  return n;
}

function validatePrediction(body) {
  const innings = Number(body.innings);
  const over = Number(body.over);
  if (!Number.isInteger(innings) || innings < 1) throw new HttpError(400, 'invalid_prediction', 'innings must be a whole number of 1 or more.');
  if (!Number.isInteger(over) || over < 1 || over > OVERS_PER_INNINGS) {
    throw new HttpError(400, 'invalid_prediction', `over must be a whole number from 1 to ${OVERS_PER_INNINGS}.`);
  }
  if (!BUCKETS.includes(body.bucket)) throw new HttpError(400, 'invalid_prediction', 'bucket must be 0-5, 6-10 or 11+.');
  return { innings, over, bucket: body.bucket };
}

// Current innings score for one match, or null before the first ball.
async function scoreboardView(matchId) {
  const inn = await latestInnings(pool, matchId);
  if (!inn) return { status: 'upcoming', innings: null, score: null, currentOver: null };
  const balls = await inningsBalls(pool, matchId, inn.innings);
  return {
    status: inn.status === 'live' ? 'live' : 'innings_break',
    innings: {
      number: inn.innings,
      battingTeam: inn.batting_team,
      bowlingTeam: inn.bowling_team,
      status: inn.status,
    },
    score: summarizeInnings(balls),
    currentOver: balls.length ? balls[balls.length - 1].over : null,
    summary: inn.summary ?? null,
    simulatorRunning: isRunning(matchId),
  };
}

async function matchView(m) {
  const sb = await scoreboardView(m.id);
  return {
    id: m.id,
    title: m.title,
    teamA: m.team_a,
    teamB: m.team_b,
    status: sb.status,
    innings: sb.innings,
    score: sb.score,
  };
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '4kb' }));

  app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

  // ---- Auth ----
  app.post('/api/auth/signup', async (req, res) => {
    res.status(201).json(await signup(req.body ?? {}));
  });
  app.post('/api/auth/login', async (req, res) => {
    res.json(await login(req.body ?? {}));
  });
  app.get('/api/auth/me', requireAuth, (req, res) => {
    res.json({ user: publicUser(req.user) });
  });

  // ---- Matches and feed ----
  app.get('/api/matches', async (_req, res) => {
    const { rows } = await pool.query('SELECT * FROM matches ORDER BY created_at');
    res.json({ matches: await Promise.all(rows.map(matchView)) });
  });

  app.get('/api/matches/:id', loadMatch, async (req, res) => {
    res.json({ match: await matchView(req.match) });
  });

  app.get('/api/matches/:id/balls', loadMatch, async (req, res) => {
    const since = parseSince(req.query.since);
    const { rows } = await pool.query(
      'SELECT * FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq LIMIT 5000',
      [req.match.id, since],
    );
    res.json({ balls: rows.map(ballDto), hasMore: rows.length === 5000 });
  });

  app.get('/api/matches/:id/scoreboard', loadMatch, async (req, res) => {
    res.json(await scoreboardView(req.match.id));
  });

  app.get('/api/matches/:id/innings', loadMatch, async (req, res) => {
    const { rows } = await pool.query(
      'SELECT innings, batting_team, bowling_team, status, summary FROM innings WHERE match_id = $1 ORDER BY innings',
      [req.match.id],
    );
    res.json({ innings: rows });
  });

  // ---- Predictions ----
  app.get('/api/matches/:id/predictions', loadMatch, requireAuth, async (req, res) => {
    res.json({
      open: await openSlot(pool, req.match.id),
      predictions: await myPredictions(req.match.id, req.user.id),
    });
  });

  app.post('/api/matches/:id/predictions', loadMatch, requireAuth, async (req, res) => {
    const input = validatePrediction(req.body ?? {});
    const prediction = await submitPrediction(req.match.id, req.user.id, input);
    res.status(201).json({ prediction });
  });

  app.get('/api/matches/:id/leaderboard', loadMatch, async (req, res) => {
    res.json({ rows: await leaderboard(req.match.id) });
  });

  // ---- Chat ----
  app.get('/api/matches/:id/chat', loadMatch, async (req, res) => {
    res.json({ messages: await recentChat(req.match.id, parseSince(req.query.since)) });
  });

  app.post('/api/matches/:id/chat', loadMatch, requireAuth, async (req, res) => {
    const message = await postChat(req.match, req.user, req.body?.text);
    res.status(201).json({ message });
  });

  // ---- Ask the match ----
  app.post('/api/matches/:id/ask', loadMatch, async (req, res) => {
    // Per-IP limit: each question can trigger an LLM call.
    const rl = takeToken(`ask:${req.ip}`, { windowMs: 60_000, max: 20 });
    if (!rl.ok) throw new HttpError(429, 'rate_limited', 'Too many questions. Try again in a minute.', { retryAfterMs: rl.retryAfterMs });
    const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
    if (!question || question.length > 200) throw new HttpError(400, 'invalid_question', 'Question must be 1 to 200 characters.');
    res.json(await askMatch(req.match.id, question));
  });

  // ---- Admin ----
  app.post('/api/matches/:id/simulate', loadMatch, requireAuth, requireAdmin, (req, res) => {
    if (req.body?.action === 'stop') stopSimulator(req.match.id);
    else startSimulator(req.match.id);
    res.json({ matchId: req.match.id, running: isRunning(req.match.id) });
  });

  // Static client, then the API 404 and the error handler.
  app.use(express.static(PUBLIC_DIR, { index: 'index.html' }));
  app.use('/api', (_req, res) => res.status(404).json({ error: 'not_found', message: 'No such endpoint.' }));

  app.use((err, _req, res, _next) => {
    if (err instanceof HttpError) {
      if (err.extra?.retryAfterMs) res.set('Retry-After', String(Math.ceil(err.extra.retryAfterMs / 1000)));
      return res.status(err.status).json({ error: err.code, message: err.message });
    }
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid_json', message: 'Body must be valid JSON.' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'too_large', message: 'Request body is too large.' });
    console.error(err);
    res.status(500).json({ error: 'internal_error', message: 'Something went wrong. Please try again.' });
  });

  return app;
}

