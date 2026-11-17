/**
 * Local development database: runs a real PostgreSQL server inside the
 * project folder (no system install required).
 *
 *   npm run db:start      # terminal 1, keep running
 *   npm run db:setup      # terminal 2
 *
 * In production point DATABASE_URL at your own PostgreSQL server instead.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';
import dotenv from 'dotenv';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.PG_DATA_DIR || path.resolve(__dirname, '..', '.pgdata');
const port = Number(process.env.PG_PORT || 55432);
const database = process.env.PG_DATABASE || 'mechitrakar';
const user = process.env.PG_USER || 'mkt';
const password = process.env.PG_PASSWORD || 'mkt';

const pg = new EmbeddedPostgres({
  databaseDir: dataDir,
  user,
  password,
  port,
  persistent: true,
});

async function main() {
  if (!fs.existsSync(path.join(dataDir, 'PG_VERSION'))) {
    console.log(`[db] initialising PostgreSQL in ${dataDir}`);
    await pg.initialise();
  }
  await pg.start();
  try {
    await pg.createDatabase(database);
    console.log(`[db] created database ${database}`);
  } catch (err) {
    if (!/already exists/i.test(err.message)) console.log(`[db] database check: ${err.message}`);
  }

  console.log(`[db] PostgreSQL ready → postgres://${user}:${password}@127.0.0.1:${port}/${database}`);
  console.log('[db] leave this process running; press Ctrl+C to stop.');

  const stop = async () => {
    console.log('\n[db] stopping PostgreSQL…');
    try {
      await pg.stop();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  // Keep the process alive.
  await new Promise(() => {});
}

main().catch(async (err) => {
  console.error('[db] failed to start:', err);
  try {
    await pg.stop();
  } catch {
    // ignore
  }
  process.exit(1);
});
