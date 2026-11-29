import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createDatabase, createPool } from './db.js';
import {
  createDrizzleBearRepository,
  createDrizzleCommentRepository,
  createDrizzleHealthCheck,
  createDrizzleUserRepository,
} from './repositories/drizzle.js';
import type { Bear } from './schemas/bear.js';
import { listenForBearChanges } from './services/bear-changes.js';
import { Cache } from './services/cache.js';

// Invalid environment: print the reasons only (no stack trace) and stop.
let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

const pool = createPool(config.DATABASE_URL, config.DB_POOL_MAX, (err) => {
  app.log.error({ err }, 'idle database client failed');
});

const db = createDatabase(pool);

const bearListCache = new Cache<Bear[]>(60_000, 100); // TTL ms, maxSize
const app = await buildApp(
  config,
  {
    bears: createDrizzleBearRepository(db),
    comments: createDrizzleCommentRepository(db),
    health: createDrizzleHealthCheck(db),
    users: createDrizzleUserRepository(db),
  },
  bearListCache
);

try {
  await listenForBearChanges(app, config.DATABASE_URL, () => {
    bearListCache.clear();
  });
  await app.listen({ port: config.PORT, host: '0.0.0.0' });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
