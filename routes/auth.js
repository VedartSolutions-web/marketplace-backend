import crypto from 'node:crypto';
import express from 'express';
import { prisma, withTransaction } from '../db.js';
import { asyncHandler, ApiError } from '../lib/http.js';
import {
  signToken,
  hashPassword,
  verifyPassword,
  generateOtp,
  hashOtp,
  verifyToken,
  ACCOUNT_REMOVED_MESSAGE,
  impersonatingAdmin,
  touchLastActive,
} from '../lib/auth.js';
import { validators, str, requireFields } from '../lib/validate.js';
import { sendOtpEmail, isMailConfigured, sendWelcomeEmail, sendInBackground } from '../lib/mailer.js';
import { mapProfile } from '../lib/profile.js';
import { findOpenInvite } from '../lib/invites.js';

const router = express.Router();
const IS_PROD = process.env.NODE_ENV === 'production';
// A hash to verify against when the account doesn't exist, so login takes the
// same time either way and can't be used to discover registered emails.
const DUMMY_HASH = `scrypt$${'0'.repeat(32)}$${'0'.repeat(128)}`;
const OTP_TTL_MINUTES = 10;
const MAX_VERIFY_ATTEMPTS = 5;
const RESEND_COOLDOWN_SECONDS = 30;

async function issueOtp(db, user) {
  await db.emailOtp.updateMany({
    where: { userId: user.id, consumedAt: null },
    data: { consumedAt: new Date() },
  });
  const code = generateOtp();
  await db.emailOtp.create({
    data: {
      userId: user.id,
      email: user.email,
      codeHash: hashOtp(code),
      expiresAt: new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000),
    },
  });
  return code;
}

async function deliverOtp(user, code) {
  let delivered = false;
  try {
    const result = await sendOtpEmail({ to: user.email, name: user.name, code });
    delivered = result.delivered;
  } catch (err) {
    console.error('[mail] OTP delivery failed:', err.message);
  }
  return delivered;
}

function publicUser(user) {
  return { id: user.id, name: user.name, email: user.email, role: user.role, created_at: user.createdAt || null };
}

async function sessionPayload(user) {
  const profile = await prisma.sellerProfile.findUnique({ where: { userId: user.id } });
  return {
    token: signToken(user),
    user: publicUser(user),
    profile: mapProfile(profile),
    profileComplete: profile?.status === 'complete',
  };
}

// --- Vendor invitation -----------------------------------------------------
// The link from an admin's invite email: /register?invite=TOKEN.
router.get(
  '/invite/:token',
  asyncHandler(async (req, res) => {
    const invite = await findOpenInvite(prisma, req.params.token);
    res.json({
      email: invite.email,
      name: invite.name || '',
      business_name: invite.businessName || '',
      expires_at: invite.expiresAt,
    });
  }),
);

// Accept an invitation: create the seller account and sign in. The link was
// sent to this email, so no verification code is needed.
router.post(
  '/register-invite',
  asyncHandler(async (req, res) => {
    const { token, name, password, confirmPassword } = req.body || {};
    requireFields(req.body || {}, ['token', 'name', 'password', 'confirmPassword']);
    const cleanName = str(name, 120);
    validators.password(password);
    if (String(password) !== String(confirmPassword)) {
      throw new ApiError(400, 'Passwords do not match.', 'PASSWORD_MISMATCH');
    }
    const passwordHash = await hashPassword(password);

    const user = await withTransaction(async (tx) => {
      const invite = await findOpenInvite(tx, token);
      const existing = await tx.user.findUnique({ where: { email: invite.email } });
      if (existing?.emailVerifiedAt) {
        throw new ApiError(409, 'An account with this email already exists. Please sign in.', 'EMAIL_TAKEN');
      }
      const now = new Date();
      const account = existing
        ? await tx.user.update({
            where: { id: existing.id },
            data: { name: cleanName, passwordHash, emailVerifiedAt: now, role: 'seller' },
          })
        : await tx.user.create({
            data: { name: cleanName, email: invite.email, passwordHash, emailVerifiedAt: now },
          });
      await tx.sellerProfile.upsert({
        where: { userId: account.id },
        update: {},
        create: { userId: account.id, ...(invite.businessName ? { businessName: invite.businessName } : {}) },
      });
      // Only one request can turn this invite from pending to accepted.
      const claimed = await tx.vendorInvite.updateMany({
        where: { id: invite.id, status: 'pending' },
        data: { status: 'accepted', acceptedAt: now, acceptedUserId: account.id },
      });
      if (claimed.count !== 1) {
        throw new ApiError(409, 'This invitation was already used. Sign in with your email and password.', 'INVITE_USED');
      }
      return account;
    });

    sendInBackground(sendWelcomeEmail({ to: user.email, name: user.name }));
    res.status(201).json(await sessionPayload(user));
  }),
);

// --- Register --------------------------------------------------------------
router.post(
  '/register',
  asyncHandler(async (req, res) => {
    const { name, email, password, confirmPassword } = req.body || {};
    requireFields(req.body || {}, ['name', 'email', 'password', 'confirmPassword']);

    const cleanName = str(name, 120);
    const cleanEmail = validators.email(email);
    validators.password(password);
    if (String(password) !== String(confirmPassword)) {
      throw new ApiError(400, 'Passwords do not match.', 'PASSWORD_MISMATCH');
    }

    const passwordHash = await hashPassword(password);
    const existing = await prisma.user.findUnique({ where: { email: cleanEmail } });
    if (existing?.emailVerifiedAt) {
      throw new ApiError(409, 'An account with this email already exists. Please sign in.', 'EMAIL_TAKEN');
    }

    const result = await withTransaction(async (tx) => {
      let user = existing;
      if (user) {
        // Unverified signup: let them correct details and resend the code.
        user = await tx.user.update({
          where: { id: user.id },
          data: { name: cleanName, passwordHash },
        });
        await tx.sellerProfile.upsert({
          where: { userId: user.id },
          update: {},
          create: { userId: user.id },
        });
      } else {
        user = await tx.user.create({
          data: {
            name: cleanName,
            email: cleanEmail,
            passwordHash,
            profile: { create: {} },
          },
        });
      }

      const recent = await tx.emailOtp.findFirst({
        where: {
          userId: user.id,
          createdAt: { gt: new Date(Date.now() - RESEND_COOLDOWN_SECONDS * 1000) },
        },
        orderBy: { createdAt: 'desc' },
      });
      // A brand-new registration always gets a code; only repeated resends cool down.
      const code = await issueOtp(tx, user);
      return { user, code, throttled: Boolean(recent) };
    });

    const delivered = await deliverOtp(result.user, result.code);
    res.status(201).json({
      ok: true,
      email: result.user.email,
      emailSent: delivered,
      message: delivered
        ? `We emailed a 6 digit verification code to ${result.user.email}.`
        : IS_PROD
          ? 'We could not send the verification email right now. Please use "Resend code" in a minute.'
          : 'Verification code generated. SMTP is not configured, so the code is shown here for development.',
      // Never return the code in production: it would let anyone verify an
      // email address they don't own.
      ...(delivered || IS_PROD ? {} : { devCode: result.code, mailConfigured: isMailConfigured() }),
    });
  }),
);

// --- Resend OTP ------------------------------------------------------------
router.post(
  '/resend-otp',
  asyncHandler(async (req, res) => {
    const email = validators.email(req.body?.email);
    const user = await prisma.user.findUnique({ where: { email } });
    // Same answer whether or not the account exists or is already verified.
    if (!user || user.emailVerifiedAt) {
      return res.json({ ok: true, emailSent: true, message: 'If this email needs verification, a new code is on its way.' });
    }

    const recent = await prisma.emailOtp.findFirst({
      where: {
        userId: user.id,
        createdAt: { gt: new Date(Date.now() - RESEND_COOLDOWN_SECONDS * 1000) },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (recent) {
      const wait =
        RESEND_COOLDOWN_SECONDS -
        Math.floor((Date.now() - new Date(recent.createdAt).getTime()) / 1000);
      throw new ApiError(429, `Please wait ${Math.max(wait, 1)}s before requesting a new code.`, 'COOLDOWN');
    }

    const code = await issueOtp(prisma, user);
    const delivered = await deliverOtp(user, code);
    res.json({
      ok: true,
      emailSent: delivered,
      message: delivered
        ? 'A new code is on its way.'
        : IS_PROD
          ? 'We could not send the email right now. Please try again shortly.'
          : 'New code generated (development mode).',
      ...(delivered || IS_PROD ? {} : { devCode: code }),
    });
  }),
);

// --- Verify OTP ------------------------------------------------------------
router.post(
  '/verify-otp',
  asyncHandler(async (req, res) => {
    const email = validators.email(req.body?.email);
    const code = validators.otp(req.body?.code);

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) throw new ApiError(400, 'That code is incorrect or has expired.', 'INVALID_OTP');
    if (user.emailVerifiedAt) return res.json({ ok: true, alreadyVerified: true });

    const record = await prisma.emailOtp.findFirst({
      where: { userId: user.id, consumedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    if (!record) {
      throw new ApiError(400, 'No verification code found. Please request a new one.', 'NO_OTP');
    }
    if (new Date(record.expiresAt).getTime() < Date.now()) {
      throw new ApiError(400, 'This code has expired. Please request a new one.', 'OTP_EXPIRED');
    }
    // Claim one attempt atomically BEFORE comparing. Counting after the check
    // lets parallel requests all see "0 attempts" and brute-force the code.
    const claimed = await prisma.emailOtp.updateMany({
      where: { id: record.id, consumedAt: null, attempts: { lt: MAX_VERIFY_ATTEMPTS } },
      data: { attempts: { increment: 1 } },
    });
    if (claimed.count === 0) {
      throw new ApiError(429, 'Too many incorrect attempts. Request a new code.', 'TOO_MANY_ATTEMPTS');
    }
    const given = Buffer.from(hashOtp(code));
    const stored = Buffer.from(record.codeHash);
    if (given.length !== stored.length || !crypto.timingSafeEqual(given, stored)) {
      throw new ApiError(400, 'That code is incorrect. Please check and try again.', 'INVALID_OTP');
    }

    await withTransaction(async (tx) => {
      const used = await tx.emailOtp.updateMany({
        where: { id: record.id, consumedAt: null },
        data: { consumedAt: new Date() },
      });
      if (used.count === 0) throw new ApiError(400, 'This code was already used.', 'OTP_USED');
      await tx.user.update({
        where: { id: user.id },
        data: { emailVerifiedAt: new Date() },
      });
      await tx.sellerProfile.upsert({
        where: { userId: user.id },
        update: {},
        create: { userId: user.id },
      });
    });

    // The account is usable from here, so this is the real "registered" moment.
    sendInBackground(sendWelcomeEmail({ to: user.email, name: user.name }));

    res.json({ ok: true, verified: true, email: user.email });
  }),
);

// --- Login -----------------------------------------------------------------
router.post(
  '/login',
  asyncHandler(async (req, res) => {
    requireFields(req.body || {}, ['email', 'password']);
    const email = validators.email(req.body?.email);
    const password = String(req.body?.password ?? '');

    const user = await prisma.user.findUnique({ where: { email } });
    const passwordOk = await verifyPassword(password, user?.passwordHash || DUMMY_HASH);
    if (!user || !passwordOk) {
      throw new ApiError(401, 'Incorrect email or password.', 'BAD_CREDENTIALS');
    }
    if (user.role === 'seller') {
      const profile = await prisma.sellerProfile.findUnique({ where: { userId: user.id }, select: { status: true } });
      if (profile?.status === 'removed') throw new ApiError(403, ACCOUNT_REMOVED_MESSAGE, 'ACCOUNT_REMOVED');
    }
    if (!user.emailVerifiedAt) {
      throw new ApiError(403, 'Please verify your email before signing in.', 'EMAIL_NOT_VERIFIED', {
        email: user.email,
      });
    }

    touchLastActive(user);
    res.json(await sessionPayload(user));
  }),
);

// --- Session ---------------------------------------------------------------
router.get(
  '/me',
  asyncHandler(async (req, res) => {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) throw new ApiError(401, 'Not signed in.', 'NO_TOKEN');
    let payload;
    try {
      payload = verifyToken(header.slice(7).trim());
    } catch {
      throw new ApiError(401, 'Your session has expired.', 'BAD_TOKEN');
    }
    const user = await prisma.user.findUnique({ where: { id: Number(payload.sub) } });
    if (!user) throw new ApiError(401, 'Account not found.', 'NO_USER');
    if (user.role === 'seller') {
      const profile = await prisma.sellerProfile.findUnique({ where: { userId: user.id }, select: { status: true } });
      if (profile?.status === 'removed') throw new ApiError(401, ACCOUNT_REMOVED_MESSAGE, 'ACCOUNT_REMOVED');
    }
    const data = await sessionPayload(user);
    delete data.token;
    // An admin signed in as this seller: the panel shows "Back to admin".
    const admin = await impersonatingAdmin(payload);
    if (admin) data.impersonated_by = { id: admin.id, name: admin.name, email: admin.email };
    else touchLastActive(user);
    res.json(data);
  }),
);

export default router;