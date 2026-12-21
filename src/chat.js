import { pool } from './db.js';
import { HttpError } from './errors.js';
import { publish } from './hub.js';
import { moderate } from './ai.js';

// Sliding-window limiter, in memory. Each key keeps the timestamps of its recent hits.
const WINDOW_MS = Number(process.env.CHAT_WINDOW_MS ?? 10_000);
const MAX_PER_WINDOW = Number(process.env.CHAT_MAX_PER_WINDOW ?? 5);
const hits = new Map();

export function takeToken(key, { now = Date.now(), windowMs = WINDOW_MS, max = MAX_PER_WINDOW } = {}) {
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= max) {
    hits.set(key, recent);
    return { ok: false, retryAfterMs: windowMs - (now - recent[0]) };
  }
  recent.push(now);
  hits.set(key, recent);
  return { ok: true };
}

// Drop idle keys so the map does not grow without bound.
setInterval(() => {
  const now = Date.now();
  for (const [key, ts] of hits) if (!ts.some((t) => now - t < WINDOW_MS)) hits.delete(key);
}, 60_000).unref();

export const toChat = (r) => ({ id: Number(r.id), matchId: r.match_id, userName: r.user_name, text: r.text, at: new Date(r.created_at).toISOString() });

export async function postChat(match, user, rawText) {
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  if (!text || text.length > 280) throw new HttpError(400, 'invalid_text', 'Message must be 1 to 280 characters.');

  // Rate limit before moderation, so a flood of blocked messages cannot run up LLM calls.
  const rl = takeToken(`chat:${user.id}`);
  if (!rl.ok) {
    throw new HttpError(429, 'rate_limited', 'Slow down: you can send 5 messages every 10 seconds.', {
      retryAfterMs: rl.retryAfterMs,
    });
  }

  const verdict = await moderate(text);
  if (!verdict.allowed) throw new HttpError(422, 'moderated', verdict.reason);

  const { rows } = await pool.query(
    `INSERT INTO chat_messages (match_id, user_id, user_name, text)
     VALUES ($1, $2, $3, $4) RETURNING id, match_id, user_name, text, created_at`,
    [match.id, user.id, user.name, text],
  );
  const msg = toChat(rows[0]);
  publish(match.id, { type: 'chat', ...msg });
  return msg;
}

export async function recentChat(matchId, sinceId) {
  if (sinceId > 0) {
    const { rows } = await pool.query(
      'SELECT * FROM chat_messages WHERE match_id = $1 AND id > $2 ORDER BY id LIMIT 100',
      [matchId, sinceId],
    );
    return rows.map(toChat);
  }
  const { rows } = await pool.query(
    'SELECT * FROM (SELECT * FROM chat_messages WHERE match_id = $1 ORDER BY id DESC LIMIT 50) t ORDER BY id',
    [matchId],
  );
  return rows.map(toChat);
}
