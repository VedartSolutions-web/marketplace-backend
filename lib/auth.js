import crypto from 'node:crypto';
import { promisify } from 'node:util';
import jwt from 'jsonwebtoken';
import { prisma } from '../db.js';
import { ApiError } from './http.js';

const IS_PROD = process.env.NODE_ENV === 'production';
if (IS_PROD && (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32)) {
  throw new Error('JWT_SECRET must be set (32+ random characters) when NODE_ENV=production.');
}
const scrypt = promisify(crypto.scrypt);
const SECRET = process.env.JWT_SECRET || 'dev-only-secret-change-me';
const EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';

export function signToken(user) {
  return jwt.sign({ sub: user.id, role: user.role }, SECRET, {
    expiresIn: EXPIRES_IN,
    algorithm: 'HS256',
  });
}

export function verifyToken(token) {
  return jwt.verify(token, SECRET, { algorithms: ['HS256'] });
}

// Async scrypt runs off the main thread, so a burst of logins can't freeze the API.
export async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = (await scrypt(String(password), salt, 64)).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export async function verifyPassword(password, stored) {
  try {
    const [scheme, salt, hash] = String(stored).split('$');
    if (scheme !== 'scrypt' || !salt || !hash) return false;
    const candidate = await scrypt(String(password), salt, 64);
    const expected = Buffer.from(hash, 'hex');
    if (candidate.length !== expected.length) return false;
    return crypto.timingSafeEqual(candidate, expected);
  } catch {
    return false;
  }
}

export function generateOtp() {
  return String(crypto.randomInt(100000, 1000000));
}

export const hashOtp = (code) => crypto.createHash('sha256').update(String(code)).digest('hex');

export async function requireAuth(req, _res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null;
    if (!token) throw new ApiError(401, 'Please sign in to continue.', 'NO_TOKEN');
    let payload;
    try {
      payload = verifyToken(token);
    } catch {
      throw new ApiError(401, 'Your session has expired. Please sign in again.', 'BAD_TOKEN');
    }
    const found = await prisma.user.findUnique({
      where: { id: Number(payload.sub) },
      select: { id: true, name: true, email: true, role: true, profile: { select: { status: true } } },
    });
    if (!found) throw new ApiError(401, 'Account not found.', 'NO_USER');
    // A seller an admin removed is signed out everywhere.
    if (found.role === 'seller' && found.profile?.status === 'removed') {
      throw new ApiError(401, ACCOUNT_REMOVED_MESSAGE, 'ACCOUNT_REMOVED');
    }
    const { profile: _profile, ...user } = found;
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

export const ACCOUNT_REMOVED_MESSAGE =
  'This seller account has been closed. Contact MeChitrakar support if you think this is a mistake.';

export function requireAdmin(req, _res, next) {
  if (req.user?.role !== 'admin') {
    return next(new ApiError(403, 'Administrator access required.', 'FORBIDDEN'));
  }
  next();
}

export async function getProfileStatus(userId) {
  const profile = await prisma.sellerProfile.findUnique({
    where: { userId },
    select: { status: true },
  });
  return profile?.status || 'pending';
}

export async function requireCompleteProfile(req, _res, next) {
  try {
    const status = await getProfileStatus(req.user.id);
    if (status !== 'complete') {
      throw new ApiError(403, 'Complete your seller profile to continue.', 'PROFILE_INCOMPLETE');
    }
    next();
  } catch (err) {
    next(err);
  }
}