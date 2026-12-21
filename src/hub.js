// WebSocket fan-out.
//
// Every message a fan receives is pushed by `publish`. Without REDIS_URL the message goes
// straight to this process's sockets. With REDIS_URL it is published to a Redis channel, and
// every instance (including this one) subscribes and fans out to its own sockets. That lets
// the hub run across several instances.
//
// Reconnect: a client sends `since` (its last seq). The server replays every stored ball after
// that seq, in order, before live balls. Live messages that arrive during the replay are
// buffered, then flushed with duplicates removed.
import { WebSocket, WebSocketServer } from 'ws';
import { pool } from './db.js';
import { ballDto } from './scoring.js';
import { createClient } from 'redis';

const rooms = new Map(); // matchId -> Set<client>
const REPLAY_PAGE = 500;
const MAX_BUFFERED_BYTES = 1_000_000; // slow consumers beyond this are disconnected
const HEARTBEAT_MS = 30_000;
let redisPub = null;

export async function initHub(server, { redisUrl } = {}) {
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname !== '/ws') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws, req) => {
    onConnection(ws, req).catch((err) => {
      console.error('[hub] connection failed', err);
      ws.close(1011, 'internal_error');
    });
  });

  // Heartbeat: drop sockets that stopped answering pings.
  const alive = new WeakMap();
  wss.on('connection', (ws) => {
    alive.set(ws, true);
    ws.on('pong', () => alive.set(ws, true));
  });
  setInterval(() => {
    for (const ws of wss.clients) {
      if (alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      ws.ping();
    }
  }, HEARTBEAT_MS).unref();

  if (redisUrl) {
    redisPub = createClient({ url: redisUrl });
    redisPub.on('error', (err) => console.error('[redis]', err.message));
    await redisPub.connect();
    const sub = redisPub.duplicate();
    sub.on('error', (err) => console.error('[redis]', err.message));
    await sub.connect();
    await sub.pSubscribe('match:*', (message, channel) => {
      deliver(channel.slice('match:'.length), JSON.parse(message));
    });
    console.log('[hub] fan-out via Redis pub/sub');
  }
  return wss;
}

export function publish(matchId, msg) {
  if (redisPub) {
    redisPub.publish(`match:${matchId}`, JSON.stringify(msg)).catch((err) => {
      console.error('[redis] publish failed', err.message);
    });
    return;
  }
  deliver(matchId, msg);
}

function deliver(matchId, msg) {
  // Serialise once per message, not once per socket. At fan-out sizes this is the hot path.
  const payload = JSON.stringify(msg);
  for (const client of rooms.get(matchId) ?? []) {
    if (client.replaying) client.buffer.push({ msg, payload });
    else sendTo(client, msg, payload);
  }
}

function sendTo(client, msg, payload = JSON.stringify(msg)) {
  // Balls are the only messages that carry a seq we must not repeat. Commentary, chat and
  // leaderboard updates always go out because they are updates to earlier messages.
  if (msg.type === 'ball') {
    if (msg.seq <= client.lastSeq) return;
    client.lastSeq = msg.seq;
  }
  const ws = client.ws;
  if (ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
    ws.close(1013, 'slow_consumer');
    return;
  }
  ws.send(payload);
}

async function onConnection(ws, req) {
  const url = new URL(req.url, 'http://localhost');
  const matchId = url.searchParams.get('matchId');
  const since = Number(url.searchParams.get('since') ?? '0');
  if (!matchId || !Number.isInteger(since) || since < 0) {
    ws.close(1008, 'bad_params');
    return;
  }
  const { rowCount } = await pool.query('SELECT 1 FROM matches WHERE id = $1', [matchId]);
  if (!rowCount) {
    ws.close(4404, 'match_not_found');
    return;
  }

  const client = { ws, matchId, lastSeq: since, replaying: true, buffer: [] };
  if (!rooms.has(matchId)) rooms.set(matchId, new Set());
  rooms.get(matchId).add(client);
  ws.on('close', () => rooms.get(matchId)?.delete(client));
  ws.on('error', () => {});
  ws.on('message', () => {}); // clients only listen

  sendTo(client, { type: 'hello', matchId, since, at: new Date().toISOString() });

  try {
    for (;;) {
      const { rows } = await pool.query(
        'SELECT * FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq LIMIT $3',
        [matchId, client.lastSeq, REPLAY_PAGE],
      );
      for (const r of rows) sendTo(client, { type: 'ball', matchId, ...ballDto(r) });
      if (rows.length < REPLAY_PAGE) break;
    }
  } catch (err) {
    console.error('[hub] replay failed', err);
    ws.close(1011, 'replay_failed');
    return;
  }

  // The replay loop has no await after its last query, so nothing can slip in between here.
  client.replaying = false;
  for (const { msg, payload } of client.buffer.splice(0)) sendTo(client, msg, payload);
  sendTo(client, { type: 'caught_up', matchId, lastSeq: client.lastSeq });
}
