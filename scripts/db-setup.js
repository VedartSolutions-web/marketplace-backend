import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { prisma, disconnect } from '../db.js';
import { seedDatabase } from '../seed.js';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(__dirname, '..');
const reset = process.argv.includes('--reset');

/**
 * Applies the committed Prisma migrations. Uses the local CLI so this works
 * offline (no npx network lookup).
 */
function migrate() {
  const cli = path.resolve(backendDir, 'node_modules', 'prisma', 'build', 'index.js');
  console.log('[db] applying Prisma migrations…');
  const result = spawnSync(process.execPath, [cli, 'migrate', 'deploy'], {
    cwd: backendDir,
    stdio: 'inherit',
    env: process.env,
  });
  if (result.status !== 0) {
    throw new Error(
      'prisma migrate deploy failed. Check DATABASE_URL and that the database is running (npm run db:start).',
    );
  }
}

async function main() {
  migrate();

  const userCount = await prisma.user.count();
  if (reset || userCount === 0) {
    await seedDatabase();
  } else {
    console.log(
      `[db] migrations up to date — ${userCount} users already present (use "npm run db:reset" for demo data).`,
    );
  }
}

main()
  .then(() => disconnect())
  .catch(async (err) => {
    console.error('[db] setup failed:', err.message);
    await disconnect();
    process.exit(1);
  });
