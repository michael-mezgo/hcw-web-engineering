import { setTimeout } from 'node:timers/promises';

import { loadConfig } from './config.js';
import { createDatabase, createPool } from './db.js';
import { processNextJob } from './services/jobs.js';

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

const pool = createPool(config.DATABASE_URL, 1, (err) => {
  console.error('database client failed', err);
});
const db = createDatabase(pool);
const shutdown = new AbortController();
process.once('SIGINT', () => {
  shutdown.abort();
});
process.once('SIGTERM', () => {
  shutdown.abort();
});

try {
  while (!shutdown.signal.aborted) {
    try {
      if (await processNextJob(db)) continue;
    } catch (err) {
      console.error('Could not process job:', err);
    }
    await setTimeout(1000);
  }
} finally {
  await pool.end();
}
