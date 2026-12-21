// Ball simulator. It drives an endless demo match: one delivery every BALL_INTERVAL_MS,
// innings of 20 overs or 10 wickets, a short break between innings, then the next innings.
// It is the only writer of balls, so it can assign seq numbers without contention.
import { pool, withMatchLock } from './db.js';
import { publish } from './hub.js';
import { ballDto, biggestOver, BALLS_PER_OVER, LEGAL_BALLS_PER_INNINGS, MAX_WICKETS, scoreLine, summarizeInnings, topBatter, topBowler } from './scoring.js';
import { settleOver } from './predictions.js';
import { commentaryFor, highlightsFor } from './ai.js';
import { inningsBalls, latestInnings } from './queries.js';

const TICK_MS = Number(process.env.BALL_INTERVAL_MS ?? 3000);
const BREAK_MS = Number(process.env.INNINGS_BREAK_MS ?? 20000);

export const TEAMS = [
  {
    name: 'Mumbai Mavericks',
    players: ['Arjun Mehta', 'Rohan Iyer', 'Karan Singh', 'Vikram Rao', 'Dev Patel', 'Aman Khan', 'Neel Joshi', 'Sahil Verma', 'Rahul Nair', 'Yash Kapoor', 'Ishan Das'],
  },
  {
    name: 'Delhi Dynamos',
    players: ['Harsh Mittal', 'Kabir Shah', 'Omar Qureshi', 'Nikhil Menon', 'Pranav Desai', 'Siddharth Bhatt', 'Tanmay Roy', 'Varun Sethi', 'Gaurav Malhotra', 'Ankit Saxena', 'Rishi Pandey'],
  },
];
const BOWLERS_PER_SIDE = 5;
const teamByName = (name) => TEAMS.find((t) => t.name === name);

// Each legal delivery's runs off the bat. The weights are normalised before use.
const RUN_WEIGHTS = [[0, 0.4], [1, 0.3], [2, 0.08], [3, 0.01], [4, 0.12], [6, 0.04]];
const WICKET_KINDS = ['bowled', 'caught', 'lbw', 'caught', 'run out'];

// Seeded PRNG (mulberry32) so a run can be reproduced from its seed.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickRuns(rng) {
  const total = RUN_WEIGHTS.reduce((s, [, w]) => s + w, 0);
  let r = rng() * total;
  for (const [runs, w] of RUN_WEIGHTS) {
    if ((r -= w) < 0) return runs;
  }
  return 0;
}

export function roll(rng) {
  const r = rng();
  if (r < 0.03) return { legal: false, extraType: 'wide', runs: 0, extras: 1, wicket: false, wicketKind: null };
  if (r < 0.04) return { legal: false, extraType: 'noball', runs: pickRuns(rng), extras: 1, wicket: false, wicketKind: null };
  if (rng() < 0.05) {
    const kind = WICKET_KINDS[Math.floor(rng() * WICKET_KINDS.length)];
    return { legal: true, extraType: null, runs: 0, extras: 0, wicket: true, wicketKind: kind };
  }
  return { legal: true, extraType: null, runs: pickRuns(rng), extras: 0, wicket: false, wicketKind: null };
}

// Builds the in-memory state for an innings from the balls already stored for it. This lets
// the simulator resume after a restart.
function makeState(inn, balls) {
  const bat = teamByName(inn.batting_team);
  const bowl = teamByName(inn.bowling_team);
  const batters = bat.players;
  const battedIdx = new Set(balls.map((b) => batters.indexOf(b.batter)).filter((i) => i >= 0));
  const outIdx = new Set(balls.filter((b) => b.wicket).map((b) => batters.indexOf(b.batter)));
  const onCrease = [...battedIdx].filter((i) => !outIdx.has(i)).sort((a, b) => a - b);
  const maxUsed = battedIdx.size ? Math.max(...battedIdx) : 1;
  const fill = (list, want) => {
    for (let i = 0; list.length < want && i < batters.length; i++) if (!list.includes(i) && !outIdx.has(i)) list.push(i);
    return list;
  };
  const crease = fill([...onCrease], 2);
  const legal = balls.filter((b) => b.legal).length;
  return {
    complete: false,
    innings: inn.innings,
    battingTeam: bat.name,
    bowlingTeam: bowl.name,
    battingPlayers: batters,
    bowlers: bowl.players.slice(-BOWLERS_PER_SIDE),
    legal,
    runs: balls.reduce((s, b) => s + b.runs + b.extras, 0),
    wickets: outIdx.size,
    striker: crease[0],
    nonStriker: crease[1],
    nextIdx: Math.max(2, maxUsed + 1),
    rng: mulberry32((Date.now() ^ inn.innings * 7919) >>> 0),
  };
}

async function loadState(matchId) {
  const inn = await latestInnings(pool, matchId);
  if (!inn) return null;
  if (inn.status === 'complete') return { complete: true, innings: inn.innings };
  return makeState(inn, await inningsBalls(pool, matchId, inn.innings));
}

async function startInnings(matchId, number) {
  const bat = TEAMS[(number - 1) % 2];
  const bowl = TEAMS[number % 2];
  await pool.query(
    `INSERT INTO innings (match_id, innings, batting_team, bowling_team, status)
     VALUES ($1, $2, $3, $4, 'live')`,
    [matchId, number, bat.name, bowl.name],
  );
  console.log(`[simulator] ${matchId} innings ${number}: ${bat.name} batting`);
  return makeState({ innings: number, batting_team: bat.name, bowling_team: bowl.name }, []);
}

async function insertBall(matchId, b) {
  return withMatchLock(matchId, async (c) => {
    const { rows } = await c.query(
      `INSERT INTO balls (match_id, seq, innings, over, ball_in_over, legal, runs, extras,
                          extra_type, wicket, wicket_kind, batter, bowler)
       VALUES ($1, (SELECT COALESCE(MAX(seq), 0) + 1 FROM balls WHERE match_id = $1),
               $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING *`,
      [matchId, b.innings, b.over, b.ballInOver, b.legal, b.runs, b.extras, b.extraType, b.wicket, b.wicketKind, b.batter, b.bowler],
    );
    return rows[0];
  });
}

async function bowlDelivery(matchId, st) {
  const over = Math.floor(st.legal / BALLS_PER_OVER) + 1;
  const bowler = st.bowlers[(over - 1) % st.bowlers.length];
  const batter = st.battingPlayers[st.striker];
  const d = roll(st.rng);

  const row = await insertBall(matchId, {
    innings: st.innings,
    over,
    ballInOver: (st.legal % BALLS_PER_OVER) + 1,
    legal: d.legal,
    runs: d.runs,
    extras: d.extras,
    extraType: d.extraType,
    wicket: d.wicket,
    wicketKind: d.wicketKind,
    batter,
    bowler,
  });
  const dto = ballDto(row);

  // Advance state.
  if (d.legal) st.legal += 1;
  st.runs += d.runs + d.extras;
  if (d.wicket) {
    st.wickets += 1;
    if (st.nextIdx < st.battingPlayers.length) st.striker = st.nextIdx++;
  } else if (d.runs % 2 === 1) {
    [st.striker, st.nonStriker] = [st.nonStriker, st.striker];
  }
  if (d.legal && st.legal % BALLS_PER_OVER === 0) {
    [st.striker, st.nonStriker] = [st.nonStriker, st.striker];
  }

  publish(matchId, { type: 'ball', matchId, ...dto, score: scoreLine({ runs: st.runs, wickets: st.wickets, legalBalls: st.legal }) });

  // Commentary is generated after the ball is live and never blocks the feed.
  commentaryFor(dto)
    .then(async (text) => {
      await pool.query('UPDATE balls SET commentary = $1 WHERE match_id = $2 AND seq = $3', [text, matchId, dto.seq]);
      publish(matchId, { type: 'commentary', matchId, seq: dto.seq, text });
    })
    .catch((err) => console.error('[commentary]', err.message));

  if (d.legal && st.legal % BALLS_PER_OVER === 0) {
    await settleOver(matchId, st.innings, over);
  }

  if (st.legal >= LEGAL_BALLS_PER_INNINGS || st.wickets >= MAX_WICKETS) {
    await finishInnings(matchId, st);
    st.complete = true;
  }
  return st;
}

async function finishInnings(matchId, st) {
  const balls = await inningsBalls(pool, matchId, st.innings);
  const sl = summarizeInnings(balls);
  const facts = {
    innings: st.innings,
    battingTeam: st.battingTeam,
    runs: sl.runs,
    wickets: sl.wickets,
    overs: sl.overs,
    topBatter: topBatter(balls),
    topBowler: topBowler(balls),
    biggestOver: biggestOver(balls),
  };
  const highlights = await highlightsFor(facts);
  const summary = { ...facts, highlights };
  await pool.query(
    `UPDATE innings SET status = 'complete', ended_at = now(), summary = $3
      WHERE match_id = $1 AND innings = $2`,
    [matchId, st.innings, JSON.stringify(summary)],
  );
  publish(matchId, { type: 'innings_end', matchId, innings: st.innings, summary });
}

// Per-match control. Only one loop runs per match.
const loops = new Map();

function sleep(ms, ctl) {
  return new Promise((resolve) => {
    ctl.wake = resolve;
    ctl.timer = setTimeout(resolve, ms);
  });
}

async function run(matchId, ctl) {
  let cur = await loadState(matchId);
  while (!ctl.stopped) {
    try {
      if (!cur || cur.complete) {
        if (cur) await sleep(BREAK_MS, ctl);
        if (ctl.stopped) break;
        cur = await startInnings(matchId, (cur?.innings ?? 0) + 1);
        continue;
      }
      await sleep(TICK_MS, ctl);
      if (ctl.stopped) break;
      cur = await bowlDelivery(matchId, cur);
    } catch (err) {
      console.error('[simulator]', matchId, err);
      await sleep(TICK_MS, ctl);
    }
  }
  loops.delete(matchId);
}

export function startSimulator(matchId) {
  if (loops.has(matchId)) return;
  const ctl = { stopped: false, timer: null, wake: null };
  loops.set(matchId, ctl);
  run(matchId, ctl).catch((err) => {
    console.error('[simulator] crashed', err);
    loops.delete(matchId);
  });
}

export function stopSimulator(matchId) {
  const ctl = loops.get(matchId);
  if (!ctl) return;
  ctl.stopped = true;
  clearTimeout(ctl.timer);
  ctl.wake?.();
}

export const isRunning = (matchId) => loops.has(matchId) && !loops.get(matchId).stopped;
