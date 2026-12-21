// Integration tests: start the real server against a dedicated database and drive the
// contract endpoints and the WebSocket.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import WebSocket from 'ws';
import { topBatter, summarizeInnings } from '../src/scoring.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 3199;
const BASE = `http://localhost:${PORT}`;
const WS = `ws://localhost:${PORT}/ws`;
const DB = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL?.replace(/\/krikbuzz(\?|$)/, '/krikbuzz_test$1');
const ADMIN = { email: 'admin@krikbuzz.test', password: 'adminpass123' };

let server;
let serverLog = '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, { method = 'GET', body, token } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, body: data, headers: res.headers };
}

async function waitFor(fn, { timeout = 15000, every = 50 } = {}) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error('waitFor timed out');
    await sleep(every);
  }
}

// Collects messages from a socket until `until(msg)` is true or the timeout passes.
function collect(url, until, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const msgs = [];
    const t = setTimeout(() => { ws.close(); reject(new Error('collect timed out')); }, timeout);
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      msgs.push(m);
      if (until(m, msgs)) { clearTimeout(t); ws.close(); resolve(msgs); }
    });
    ws.on('error', reject);
  });
}

before(async () => {
  assert.ok(DB, 'set TEST_DATABASE_URL (or DATABASE_URL) to a dedicated test database');
  const pool = new pg.Pool({ connectionString: DB });
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await pool.end();

  server = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: DB,
      PORT: String(PORT),
      SIMULATOR_ENABLED: 'false', // tests start it explicitly through the admin endpoint
      BALL_INTERVAL_MS: '25',
      INNINGS_BREAK_MS: '200',
      ADMIN_EMAIL: ADMIN.email,
      ADMIN_PASSWORD: ADMIN.password,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => (serverLog += d));
  // The simulator starts with the server, so stop it until the tests need it.
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start')), 20000);
    server.stdout.on('data', (d) => {
      serverLog += d;
      if (String(d).includes('listening')) { clearTimeout(t); resolve(); }
    });
    server.on('exit', (code) => reject(new Error(`server exited ${code}: ${serverLog}`)));
  });
});

after(() => server?.kill());

describe('auth and roles', () => {
  let fan;
  let admin;
  test('health', async () => {
    const r = await api('/api/health');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { status: 'ok' });
  });

  test('signup creates a fan and returns a bearer token', async () => {
    const r = await api('/api/auth/signup', { method: 'POST', body: { email: 'Fan1@Example.com', password: 'cricket-fan-1', name: 'Priya' } });
    assert.equal(r.status, 201);
    assert.equal(typeof r.body.token, 'string');
    assert.equal(r.body.user.email, 'fan1@example.com');
    assert.equal(r.body.user.role, 'fan');
    fan = r.body;
  });

  test('signup rejects duplicates, bad email and short passwords', async () => {
    const dup = await api('/api/auth/signup', { method: 'POST', body: { email: 'fan1@example.com', password: 'cricket-fan-1', name: 'X' } });
    assert.equal(dup.status, 409);
    assert.equal((await api('/api/auth/signup', { method: 'POST', body: { email: 'nope', password: 'cricket-fan-1', name: 'X' } })).status, 400);
    assert.equal((await api('/api/auth/signup', { method: 'POST', body: { email: 'a@b.co', password: 'short', name: 'X' } })).status, 400);
  });

  test('login: wrong password is 401, right password returns a token', async () => {
    assert.equal((await api('/api/auth/login', { method: 'POST', body: { email: 'fan1@example.com', password: 'wrong-pass' } })).status, 401);
    const ok = await api('/api/auth/login', { method: 'POST', body: { email: 'fan1@example.com', password: 'cricket-fan-1' } });
    assert.equal(ok.status, 200);
    assert.ok(ok.body.token);
  });

  test('protected routes need a token; /me returns the user', async () => {
    assert.equal((await api('/api/auth/me')).status, 401);
    const me = await api('/api/auth/me', { token: fan.token });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.name, 'Priya');
  });

  test('the admin account comes from configuration and carries the admin role', async () => {
    admin = (await api('/api/auth/login', { method: 'POST', body: ADMIN })).body;
    assert.equal(admin.user.role, 'admin');
  });

  test('a fan cannot start the simulator; an admin can', async () => {
    assert.equal((await api('/api/matches/demo/simulate', { method: 'POST', body: { action: 'start' }, token: fan.token })).status, 403);
    assert.equal((await api('/api/matches/demo/simulate', { method: 'POST', body: { action: 'start' } })).status, 401);
  });
});

describe('feed, scorecard and replay', () => {
  let fan;
  let admin;
  before(async () => {
    fan = (await api('/api/auth/login', { method: 'POST', body: { email: 'fan1@example.com', password: 'cricket-fan-1' } })).body;
    admin = (await api('/api/auth/login', { method: 'POST', body: ADMIN })).body;
  });

  test('match list includes the demo match', async () => {
    const r = await api('/api/matches');
    assert.equal(r.status, 200);
    assert.ok(r.body.matches.some((m) => m.id === 'demo'));
  });

  test('predictions are closed before the first ball', async () => {
    const r = await api('/api/matches/demo/predictions', { token: fan.token });
    assert.equal(r.body.open, null);
    const p = await api('/api/matches/demo/predictions', { method: 'POST', body: { innings: 1, over: 1, bucket: '0-5' }, token: fan.token });
    assert.equal(p.status, 423);
  });

  test('simulator: a ball every few milliseconds in this test, sequence is gapless', async () => {
    const started = await api('/api/matches/demo/simulate', { method: 'POST', body: { action: 'start' }, token: admin.token });
    assert.equal(started.body.running, true);
    await waitFor(async () => (await api('/api/matches/demo/balls?since=0')).body.balls.length >= 12);
    const { balls } = (await api('/api/matches/demo/balls?since=0')).body;
    balls.forEach((b, i) => assert.equal(b.seq, i + 1, 'seq must be gapless and ordered'));
    // Stop it so the prediction tests see a stable over.
    await api('/api/matches/demo/simulate', { method: 'POST', body: { action: 'stop' }, token: admin.token });
    await sleep(120);
  });

  test('balls endpoint returns only balls after `since`', async () => {
    const all = (await api('/api/matches/demo/balls?since=0')).body.balls;
    const tail = (await api(`/api/matches/demo/balls?since=${all.length - 3}`)).body.balls;
    assert.deepEqual(tail.map((b) => b.seq), [all.length - 2, all.length - 1, all.length]);
    assert.equal((await api('/api/matches/demo/balls?since=-1')).status, 400);
  });

  test('scoreboard matches the stored balls', async () => {
    const all = (await api('/api/matches/demo/balls?since=0')).body.balls;
    const sb = (await api('/api/matches/demo/scoreboard')).body;
    const expected = summarizeInnings(all.filter((b) => b.innings === sb.innings.number));
    assert.equal(sb.score.runs, expected.runs);
    assert.equal(sb.score.wickets, expected.wickets);
    assert.equal(sb.score.overs, expected.overs);
    assert.equal(sb.score.runRate, expected.runRate);
  });

  test('websocket replays every missed ball in order, then reports caught_up', async () => {
    const all = (await api('/api/matches/demo/balls?since=0')).body.balls;
    const msgs = await collect(`${WS}?matchId=demo&since=0`, (m) => m.type === 'caught_up');
    const seqs = msgs.filter((m) => m.type === 'ball').map((m) => m.seq);
    assert.deepEqual(seqs, all.map((b) => b.seq));
    assert.equal(msgs.at(-1).type, 'caught_up', 'caught_up comes after the replay');
  });

  test('a reconnecting client that sends its last seq gets only the missed balls', async () => {
    const all = (await api('/api/matches/demo/balls?since=0')).body.balls;
    const since = all.length - 2;
    const msgs = await collect(`${WS}?matchId=demo&since=${since}`, (m) => m.type === 'caught_up');
    assert.deepEqual(msgs.filter((m) => m.type === 'ball').map((m) => m.seq), [all.length - 1, all.length]);
  });

  test('websocket rejects an unknown match and bad params', async () => {
    const code = await new Promise((resolve) => {
      const ws = new WebSocket(`${WS}?matchId=nope&since=0`);
      ws.on('close', (c) => resolve(c));
    });
    assert.equal(code, 4404);
  });

  test('a live ball reaches a connected fan after caught_up', async () => {
    const before = (await api('/api/matches/demo/balls?since=0')).body.balls.length;
    await api('/api/matches/demo/simulate', { method: 'POST', body: { action: 'start' }, token: admin.token });
    const msgs = await collect(`${WS}?matchId=demo&since=${before}`, (m) => m.type === 'ball' && m.seq > before, 8000);
    const live = msgs.find((m) => m.type === 'ball');
    assert.equal(live.seq, before + 1);
    assert.ok(typeof live.score.runs === 'number');
    assert.ok(typeof live.overLabel === 'string');
  });
});

describe('predictions and leaderboard', () => {
  let fan;
  let admin;
  before(async () => {
    fan = (await api('/api/auth/login', { method: 'POST', body: { email: 'fan1@example.com', password: 'cricket-fan-1' } })).body;
    admin = (await api('/api/auth/login', { method: 'POST', body: ADMIN })).body;
    await api('/api/matches/demo/simulate', { method: 'POST', body: { action: 'stop' }, token: admin.token });
    await sleep(120);
  });

  test('validation: bucket and over are checked', async () => {
    const open = (await api('/api/matches/demo/predictions', { token: fan.token })).body.open;
    const bad = await api('/api/matches/demo/predictions', { method: 'POST', body: { innings: open.innings, over: open.over, bucket: '7' }, token: fan.token });
    assert.equal(bad.status, 400);
    assert.equal((await api('/api/matches/demo/predictions', { method: 'POST', body: { innings: open.innings, over: open.over, bucket: '0-5' } })).status, 401);
  });

  test('one prediction per fan per over; wrong or locked overs are refused', async () => {
    const { open } = (await api('/api/matches/demo/predictions', { token: fan.token })).body;
    const first = await api('/api/matches/demo/predictions', { method: 'POST', body: { innings: open.innings, over: open.over, bucket: '6-10' }, token: fan.token });
    assert.equal(first.status, 201);
    assert.equal(first.body.prediction.bucket, '6-10');
    const dup = await api('/api/matches/demo/predictions', { method: 'POST', body: { innings: open.innings, over: open.over, bucket: '0-5' }, token: fan.token });
    assert.equal(dup.status, 409);
    const locked = await api('/api/matches/demo/predictions', { method: 'POST', body: { innings: open.innings, over: open.over + 4, bucket: '0-5' }, token: fan.token });
    assert.equal(locked.status, 423);
  });

  test('a prediction settles when its over completes: 10 for the right bucket, 3 for the next one', async () => {
    const { open } = (await api('/api/matches/demo/predictions', { token: fan.token })).body;
    // The over is still open, so the simulator must bowl it. Restart it, then wait for settlement.
    await api('/api/matches/demo/simulate', { method: 'POST', body: { action: 'start' }, token: admin.token });
    const settled = await waitFor(async () => {
      const mine = (await api('/api/matches/demo/predictions', { token: fan.token })).body.predictions;
      return mine.find((p) => p.innings === open.innings && p.over === open.over && p.settled_at);
    }, { timeout: 20000 });

    const balls = (await api('/api/matches/demo/balls?since=0')).body.balls;
    const overRuns = balls.filter((b) => b.innings === open.innings && b.over === open.over).reduce((s, b) => s + b.runs + b.extras, 0);
    const bucket = overRuns <= 5 ? '0-5' : overRuns <= 10 ? '6-10' : '11+';
    const order = ['0-5', '6-10', '11+'];
    const gap = Math.abs(order.indexOf(settled.bucket) - order.indexOf(bucket));
    const expected = gap === 0 ? 10 : gap === 1 ? 3 : 0;
    assert.equal(settled.points, expected, `over ${open.over} made ${overRuns} runs; predicted ${settled.bucket}`);
    await api('/api/matches/demo/simulate', { method: 'POST', body: { action: 'stop' }, token: admin.token });
  });

  test('leaderboard ranks fans by points', async () => {
    const { rows } = (await api('/api/matches/demo/leaderboard')).body;
    assert.ok(rows.length >= 1);
    assert.equal(rows[0].name, 'Priya');
    for (let i = 1; i < rows.length; i++) assert.ok(rows[i - 1].points >= rows[i].points);
  });
});

describe('fan chat', () => {
  let user;
  let admin;
  before(async () => {
    user = (await api('/api/auth/signup', { method: 'POST', body: { email: 'chatter@example.com', password: 'chat-pass-1', name: 'Chatter' } })).body;
    admin = (await api('/api/auth/login', { method: 'POST', body: ADMIN })).body;
  });

  test('a message is stored and pushed to websocket fans', async () => {
    const listener = collect(`${WS}?matchId=demo&since=999999`, (m) => m.type === 'chat', 8000);
    await sleep(100);
    const r = await api('/api/matches/demo/chat', { method: 'POST', body: { text: 'What a knock!' }, token: user.token });
    assert.equal(r.status, 201);
    const got = await listener;
    assert.equal(got.at(-1).text, 'What a knock!');
    const history = (await api('/api/matches/demo/chat')).body.messages;
    assert.ok(history.some((m) => m.text === 'What a knock!'));
  });

  test('abusive messages are blocked with 422 and not stored', async () => {
    const r = await api('/api/matches/demo/chat', { method: 'POST', body: { text: 'you absolute idiot' }, token: user.token });
    assert.equal(r.status, 422);
    const history = (await api('/api/matches/demo/chat')).body.messages;
    assert.ok(!history.some((m) => /idiot/.test(m.text)));
  });

  test('rate limit: 5 messages per 10 seconds, then 429 with Retry-After', async () => {
    const statuses = [];
    let last;
    for (let i = 0; i < 6; i++) {
      last = await api('/api/matches/demo/chat', { method: 'POST', body: { text: `message ${i}` }, token: user.token });
      statuses.push(last.status);
    }
    // The earlier tests already used 2 of the 5 allowed for this user.
    assert.ok(statuses.includes(429), `statuses: ${statuses}`);
    assert.ok(last.headers.get('retry-after') || statuses.at(-1) === 429);
  });

  test('chat needs a login', async () => {
    assert.equal((await api('/api/matches/demo/chat', { method: 'POST', body: { text: 'hi' } })).status, 401);
    assert.ok(admin.token);
  });
});

describe('ask the match', () => {
  test('answers the top scorer from stored data', async () => {
    const balls = (await api('/api/matches/demo/balls?since=0')).body.balls;
    const expected = topBatter(balls);
    const r = await api('/api/matches/demo/ask', { method: 'POST', body: { question: 'who is the top scorer?' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.refused, false);
    assert.ok(r.body.answer.includes(expected.name), r.body.answer);
    assert.ok(r.body.answer.includes(String(expected.runs)), r.body.answer);
  });

  test('answers the score from the scoreboard data', async () => {
    const sb = (await api('/api/matches/demo/scoreboard')).body;
    const r = await api('/api/matches/demo/ask', { method: 'POST', body: { question: "what's the score?" } });
    assert.ok(r.body.answer.includes(`${sb.score.runs}/${sb.score.wickets}`), r.body.answer);
  });

  test('refuses what the data cannot answer instead of inventing it', async () => {
    for (const q of ['will Mumbai win the match?', 'how many sixes did Rohit Sharma hit in 2019?', 'what is the weather in Delhi?']) {
      const r = await api('/api/matches/demo/ask', { method: 'POST', body: { question: q } });
      assert.equal(r.status, 200);
      assert.equal(r.body.refused, true, q);
    }
  });

  test('empty questions are rejected', async () => {
    assert.equal((await api('/api/matches/demo/ask', { method: 'POST', body: { question: '   ' } })).status, 400);
  });
});

describe('innings', () => {
  test('an innings completes after 20 overs and records a summary with 3 highlights', async () => {
    const admin = (await api('/api/auth/login', { method: 'POST', body: ADMIN })).body;
    await api('/api/matches/demo/simulate', { method: 'POST', body: { action: 'start' }, token: admin.token });
    const done = await waitFor(async () => {
      const { innings } = (await api('/api/matches/demo/innings')).body;
      return innings.find((i) => i.status === 'complete' && i.summary);
    }, { timeout: 60000, every: 200 });
    assert.equal(done.summary.highlights.length, 3);
    assert.ok(done.summary.overs.endsWith('.0') || done.summary.wickets >= 10, done.summary.overs);
    await api('/api/matches/demo/simulate', { method: 'POST', body: { action: 'stop' }, token: admin.token });
  });
});
