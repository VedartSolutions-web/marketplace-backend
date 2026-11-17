import { PrismaClient } from '@prisma/client';
import dotenv from 'dotenv';

dotenv.config();

const connectionString =
  process.env.DATABASE_URL || 'postgres://mkt:mkt@127.0.0.1:55432/mechitrakar';

// Prisma reads DATABASE_URL from the environment; keep it in sync with the
// default above so `npm run db:start` + `npm run dev` work with no .env file.
process.env.DATABASE_URL = connectionString;

export const prisma = new PrismaClient({
  datasourceUrl: connectionString,
  log: process.env.PRISMA_LOG === 'true' ? ['warn', 'error'] : ['error'],
});

export const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/**
 * Prisma money columns are Decimal objects. This normalises them (and anything
 * else numeric-ish) into plain numbers for the JSON API.
 */
export function num(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const n =
    typeof value === 'object' && typeof value.toNumber === 'function'
      ? value.toNumber()
      : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Runs `fn` inside an interactive transaction, rolling back on throw. */
export const withTransaction = (fn) =>
  prisma.$transaction(fn, { maxWait: 10000, timeout: 30000 });

export const disconnect = () => prisma.$disconnect();
