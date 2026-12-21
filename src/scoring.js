// Pure cricket and prediction rules. No I/O here, so every rule is unit-testable.

export const BALLS_PER_OVER = 6;
export const OVERS_PER_INNINGS = 20;
export const LEGAL_BALLS_PER_INNINGS = BALLS_PER_OVER * OVERS_PER_INNINGS;
export const MAX_WICKETS = 10;
export const BUCKETS = ['0-5', '6-10', '11+'];
export const POINTS_EXACT = 10;
export const POINTS_ADJACENT = 3;

const round2 = (n) => Math.round(n * 100) / 100;

// Runs in an over fall into one of three buckets.
export function bucketFor(runs) {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

// Buckets that sit next to this one on the scale (0-5 <-> 6-10 <-> 11+).
export function adjacentBuckets(bucket) {
  const i = BUCKETS.indexOf(bucket);
  return BUCKETS.filter((_, j) => Math.abs(j - i) === 1);
}

// 10 for the right bucket, 3 for the neighbouring one, otherwise 0.
export function scorePrediction(predicted, actual) {
  const i = BUCKETS.indexOf(predicted);
  const j = BUCKETS.indexOf(actual);
  if (i < 0 || j < 0) return 0;
  if (i === j) return POINTS_EXACT;
  return Math.abs(i - j) === 1 ? POINTS_ADJACENT : 0;
}

// Overs are counted in legal balls only: 3 wides and a no-ball do not add to the over.
export function oversLabel(legalBalls) {
  return `${Math.floor(legalBalls / BALLS_PER_OVER)}.${legalBalls % BALLS_PER_OVER}`;
}

export function scoreLine({ runs, wickets, legalBalls }) {
  return {
    runs,
    wickets,
    legalBalls,
    overs: oversLabel(legalBalls),
    runRate: legalBalls ? round2((runs * BALLS_PER_OVER) / legalBalls) : 0,
  };
}

// balls: delivery DTOs for one innings (see ballDto). Every run, including extras, counts.
export function summarizeInnings(balls) {
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  for (const b of balls) {
    runs += b.runs + b.extras;
    if (b.wicket) wickets += 1;
    if (b.legal) legalBalls += 1;
  }
  return scoreLine({ runs, wickets, legalBalls });
}

// Converts a delivery row from Postgres (snake_case) into the JSON shape clients receive.
export function ballDto(r) {
  return {
    seq: r.seq,
    innings: r.innings,
    over: r.over,
    ballInOver: r.ball_in_over,
    overLabel: `${r.over}.${r.ball_in_over}`,
    legal: r.legal,
    runs: r.runs,
    extras: r.extras,
    extraType: r.extra_type ?? null,
    wicket: r.wicket,
    wicketKind: r.wicket_kind ?? null,
    batter: r.batter,
    bowler: r.bowler,
    commentary: r.commentary ?? null,
    at: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
  };
}

// Top run scorer across the balls given. Ties break alphabetically so the answer is stable.
export function topBatter(balls) {
  const agg = new Map();
  for (const b of balls) {
    const a = agg.get(b.batter) ?? { name: b.batter, runs: 0, ballsFaced: 0 };
    a.runs += b.runs;
    if (b.legal) a.ballsFaced += 1;
    agg.set(b.batter, a);
  }
  const ranked = [...agg.values()].sort((x, y) => y.runs - x.runs || x.name.localeCompare(y.name));
  return ranked[0] ?? null;
}

// Wickets go to the bowler except for run outs.
export function topBowler(balls) {
  const agg = new Map();
  for (const b of balls) {
    const a = agg.get(b.bowler) ?? { name: b.bowler, wickets: 0, runsConceded: 0 };
    if (b.wicket && b.wicketKind !== 'run out') a.wickets += 1;
    a.runsConceded += b.runs + b.extras;
    agg.set(b.bowler, a);
  }
  const ranked = [...agg.values()].sort(
    (x, y) => y.wickets - x.wickets || x.runsConceded - y.runsConceded || x.name.localeCompare(y.name),
  );
  return ranked[0] ?? null;
}

export function biggestOver(balls) {
  const byOver = new Map();
  for (const b of balls) byOver.set(b.over, (byOver.get(b.over) ?? 0) + b.runs + b.extras);
  let best = null;
  for (const [over, runs] of byOver) {
    if (!best || runs > best.runs || (runs === best.runs && over < best.over)) best = { over, runs };
  }
  return best;
}
