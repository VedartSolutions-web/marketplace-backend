import express from 'express';
import { prisma } from '../db.js';
import { asyncHandler, ApiError } from '../lib/http.js';
import { requireAuth, requireAdmin } from '../lib/auth.js';
import { validators, str } from '../lib/validate.js';
import { isMailConfigured, sendVendorInviteEmail } from '../lib/mailer.js';
import {
  RESEND_COOLDOWN_SECONDS,
  hashInviteToken,
  inviteExpiry,
  inviteLink,
  inviteState,
  mapInvite,
  newInviteToken,
} from '../lib/invites.js';

/**
 * Admin → Invite vendor.
 *   GET    /api/admin/invites            list (+ counts)
 *   POST   /api/admin/invites            { email, name?, business_name?, message? }
 *   POST   /api/admin/invites/:id/resend new link, new 14 days
 *   POST   /api/admin/invites/:id/cancel the link stops working
 */
const router = express.Router();
router.use(requireAuth, requireAdmin);

const include = { invitedBy: { select: { name: true } } };

/**
 * Email the invite. The link is also returned to the admin (only admins reach
 * these routes), so it can be shared on WhatsApp when email is not set up.
 */
async function sendInvite(invite, token, admin) {
  const link = inviteLink(token);
  let emailSent = false;
  let emailError = null;
  try {
    const result = await sendVendorInviteEmail({
      to: invite.email,
      name: invite.name,
      businessName: invite.businessName,
      message: invite.message,
      link,
      expiresAt: invite.expiresAt,
      invitedBy: admin?.name,
    });
    emailSent = Boolean(result?.delivered);
  } catch (err) {
    emailError = err.message;
    console.error('[invites] email failed:', err.message);
  }
  return {
    link,
    email_sent: emailSent,
    message: emailSent
      ? `Invitation emailed to ${invite.email}.`
      : emailError
        ? `The invitation was saved but the email could not be sent (${emailError}). Copy the link and share it yourself.`
        : isMailConfigured()
          ? 'The invitation was saved. Copy the link and share it yourself.'
          : 'Email is not set up on the server, so no email was sent. Copy the link and share it with the vendor.',
  };
}

router.get(
  '/',
  asyncHandler(async (_req, res) => {
    const rows = await prisma.vendorInvite.findMany({ include, orderBy: { createdAt: 'desc' }, take: 500 });
    const invites = rows.map(mapInvite);
    const counts = { pending: 0, accepted: 0, expired: 0, cancelled: 0 };
    for (const i of invites) counts[i.status] = (counts[i.status] || 0) + 1;
    res.json({ invites, counts });
  }),
);

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const email = validators.email(body.email);
    const name = str(body.name, 120) || null;
    const businessName = str(body.business_name, 160) || null;
    const message = str(body.message, 500) || null;

    const user = await prisma.user.findUnique({ where: { email } });
    if (user?.emailVerifiedAt || user?.role === 'admin') {
      throw new ApiError(
        409,
        user.role === 'admin'
          ? 'This email belongs to an admin account.'
          : 'This email already has a seller account. Find it on the Sellers page.',
        'ALREADY_REGISTERED',
      );
    }

    // One open invite per email: inviting again replaces the old link.
    await prisma.vendorInvite.updateMany({
      where: { email, status: 'pending' },
      data: { status: 'cancelled' },
    });

    const token = newInviteToken();
    const invite = await prisma.vendorInvite.create({
      data: {
        email,
        name,
        businessName,
        message,
        tokenHash: hashInviteToken(token),
        expiresAt: inviteExpiry(),
        invitedById: req.user.id,
      },
      include,
    });
    const sent = await sendInvite(invite, token, req.user);
    res.status(201).json({ invite: mapInvite(invite), ...sent });
  }),
);

async function loadInvite(req) {
  const id = Number(req.params.id);
  const invite = Number.isInteger(id) ? await prisma.vendorInvite.findUnique({ where: { id }, include }) : null;
  if (!invite) throw new ApiError(404, 'Invitation not found.', 'NOT_FOUND');
  return invite;
}

router.post(
  '/:id/resend',
  asyncHandler(async (req, res) => {
    const invite = await loadInvite(req);
    const state = inviteState(invite);
    if (state === 'accepted') throw new ApiError(409, 'This vendor already joined.', 'INVITE_USED');
    if (state === 'pending') {
      const wait = Math.ceil(
        (new Date(invite.lastSentAt).getTime() + RESEND_COOLDOWN_SECONDS * 1000 - Date.now()) / 1000,
      );
      if (wait > 0) throw new ApiError(429, `Please wait ${wait} seconds before sending it again.`, 'TOO_SOON');
    }
    const user = await prisma.user.findUnique({ where: { email: invite.email } });
    if (user?.emailVerifiedAt) {
      throw new ApiError(409, 'This email already has a seller account. Find it on the Sellers page.', 'ALREADY_REGISTERED');
    }
    // A new link each time: the old one stops working.
    const token = newInviteToken();
    const updated = await prisma.vendorInvite.update({
      where: { id: invite.id },
      data: {
        tokenHash: hashInviteToken(token),
        status: 'pending',
        expiresAt: inviteExpiry(),
        sentCount: { increment: 1 },
        lastSentAt: new Date(),
      },
      include,
    });
    const sent = await sendInvite(updated, token, req.user);
    res.json({ invite: mapInvite(updated), ...sent });
  }),
);

router.post(
  '/:id/cancel',
  asyncHandler(async (req, res) => {
    const invite = await loadInvite(req);
    if (invite.status === 'accepted') throw new ApiError(409, 'This vendor already joined.', 'INVITE_USED');
    const updated = await prisma.vendorInvite.update({
      where: { id: invite.id },
      data: { status: 'cancelled' },
      include,
    });
    res.json({ invite: mapInvite(updated) });
  }),
);

export default router;