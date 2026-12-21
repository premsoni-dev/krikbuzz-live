import http from 'node:http';
import { createApp } from './app.js';
import { ensureAdmin } from './auth.js';
import { ensureMatch, migrate, pool } from './db.js';
import { initHub } from './hub.js';
import { startSimulator } from './simulator.js';

const PORT = Number(process.env.PORT ?? 3000);

async function main() {
  await migrate();
  await ensureMatch({ id: 'demo', title: 'Mumbai Mavericks vs Delhi Dynamos (live demo)', teamA: 'Mumbai Mavericks', teamB: 'Delhi Dynamos' });
  await ensureAdmin();

  const server = http.createServer(createApp());
  await initHub(server, { redisUrl: process.env.REDIS_URL });

  server.listen(PORT, () => console.log(`Krikbuzz Live listening on http://localhost:${PORT}`));

  // Only one instance should drive the simulator. Set SIMULATOR_ENABLED=false on the others.
  if (process.env.SIMULATOR_ENABLED !== 'false') startSimulator('demo');

  const shutdown = async () => {
    server.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('Failed to start:', err);
  process.exit(1);
});
