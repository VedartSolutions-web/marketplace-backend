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
} from '../lib/auth.js';
import { validators, str, requireFields } from '../lib/validate.js';
import { sendOtpEmail, isMailConfigured, sendWelcomeEmail, sendInBackground } from '../lib/mailer.js';
import { mapProfile } from '../lib/profile.js';

const router = express.Router();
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
  return { id: user.id, name: user.name, email: user.email, role: user.role };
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
          data: { name: cleanName, passwordHash: hashPassword(password) },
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
            passwordHash: hashPassword(password),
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
        : 'Verification code generated. SMTP is not configured, so the code is shown here for development.',
      ...(delivered ? {} : { devCode: result.code, mailConfigured: isMailConfigured() }),
    });
  }),
);

// --- Resend OTP ------------------------------------------------------------
router.post(
  '/resend-otp',
  asyncHandler(async (req, res) => {
    const email = validators.email(req.body?.email);
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) throw new ApiError(404, 'No account found for this email.', 'NOT_FOUND');
    if (user.emailVerifiedAt) {
      throw new ApiError(400, 'This email is already verified. Please sign in.', 'ALREADY_VERIFIED');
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
      message: delivered ? 'A new code is on its way.' : 'New code generated (development mode).',
      ...(delivered ? {} : { devCode: code }),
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
    if (!user) throw new ApiError(404, 'No account found for this email.', 'NOT_FOUND');
    if (user.emailVerifiedAt) return res.json({ ok: true, alreadyVerified: true });

    const record = await prisma.emailOtp.findFirst({
      where: { userId: user.id, consumedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    if (!record) {
      throw new ApiError(400, 'No verification code found. Please request a new one.', 'NO_OTP');
    }
    if (record.attempts >= MAX_VERIFY_ATTEMPTS) {
      throw new ApiError(429, 'Too many incorrect attempts. Request a new code.', 'TOO_MANY_ATTEMPTS');
    }
    if (new Date(record.expiresAt).getTime() < Date.now()) {
      throw new ApiError(400, 'This code has expired. Please request a new one.', 'OTP_EXPIRED');
    }
    if (record.codeHash !== hashOtp(code)) {
      await prisma.emailOtp.update({
        where: { id: record.id },
        data: { attempts: { increment: 1 } },
      });
      throw new ApiError(400, 'That code is incorrect. Please check and try again.', 'INVALID_OTP');
    }

    await withTransaction(async (tx) => {
      await tx.emailOtp.update({ where: { id: record.id }, data: { consumedAt: new Date() } });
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
    if (!user || !verifyPassword(password, user.passwordHash)) {
      throw new ApiError(401, 'Incorrect email or password.', 'BAD_CREDENTIALS');
    }
    if (!user.emailVerifiedAt) {
      throw new ApiError(403, 'Please verify your email before signing in.', 'EMAIL_NOT_VERIFIED', {
        email: user.email,
      });
    }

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
    const data = await sessionPayload(user);
    delete data.token;
    res.json(data);
  }),
);

export default router;
