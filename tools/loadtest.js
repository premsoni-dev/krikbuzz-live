// Fan-out check: N WebSocket clients watch the demo match. For every ball we measure how long
// it took to reach each client (from the server's stored timestamp), and whether every client
// got every ball.
//
//   node tools/loadtest.js --url http://localhost:3000 --clients 50 --seconds 20
import WebSocket from 'ws';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => {
  if (a.startsWith('--')) acc.push([a.slice(2), arr[i + 1]]);
  return acc;
}, []));
const base = args.url ?? 'http://localhost:3000';
const clients = Number(args.clients ?? 50);
const seconds = Number(args.seconds ?? 20);
const matchId = args.match ?? 'demo';
const wsBase = base.replace(/^http/, 'ws');

const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : NaN);

const { balls: startBalls } = await (await fetch(`${base}/api/matches/${matchId}/balls?since=0`)).json();
const startSeq = startBalls.at(-1)?.seq ?? 0;

const latencies = [];
const receivers = new Map(); // seq -> Set(clientIndex)
let connected = 0;
let errors = 0;

const sockets = [];
for (let i = 0; i < clients; i++) {
  const ws = new WebSocket(`${wsBase}/ws?matchId=${matchId}&since=${startSeq}`);
  sockets.push(ws);
  ws.on('open', () => connected++);
  ws.on('error', () => errors++);
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.type !== 'ball') return;
    const now = Date.now();
    latencies.push(now - Date.parse(m.at));
    if (!receivers.has(m.seq)) receivers.set(m.seq, new Set());
    receivers.get(m.seq).add(i);
  });
}

await new Promise((r) => setTimeout(r, seconds * 1000));
sockets.forEach((ws) => ws.close());

const sorted = [...latencies].sort((a, b) => a - b);
const seqs = [...receivers.keys()].sort((a, b) => a - b);
const perBall = seqs.map((s) => receivers.get(s).size);
const complete = perBall.filter((n) => n === clients).length;

console.log(`clients connected: ${connected}/${clients} (errors: ${errors})`);
console.log(`balls observed: ${seqs.length} (seq ${seqs[0] ?? '-'}..${seqs.at(-1) ?? '-'})`);
console.log(`delivery latency ms: p50=${pct(sorted, 50)} p95=${pct(sorted, 95)} p99=${pct(sorted, 99)} max=${sorted.at(-1) ?? NaN}`);
console.log(`balls delivered to every client: ${complete}/${seqs.length}`);
console.log(`every ball within 1000 ms: ${sorted.every((l) => l <= 1000)}`);
process.exit(0);
