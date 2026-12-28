import crypto from 'node:crypto';
import { ApiError } from './http.js';

/** How long an invitation link works. */
export const INVITE_DAYS = 14;
/** Minimum gap between two emails for the same invite. */
export const RESEND_COOLDOWN_SECONDS = 60;

export const newInviteToken = () => crypto.randomBytes(32).toString('base64url');
export const hashInviteToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
export const inviteExpiry = (from = new Date()) => new Date(from.getTime() + INVITE_DAYS * 24 * 3600 * 1000);

/** Seller panel address the invite link opens (SELLER_PANEL_URL, else the first CORS origin). */
export function panelUrl() {
  const configured = process.env.SELLER_PANEL_URL || String(process.env.CORS_ORIGIN || '').split(',')[0];
  return String(configured || 'http://localhost:3000').trim().replace(/\/+$/, '');
}

export const inviteLink = (token) => `${panelUrl()}/register?invite=${encodeURIComponent(token)}`;

/** pending | accepted | cancelled | expired */
export function inviteState(invite, now = new Date()) {
  if (invite.status === 'pending' && new Date(invite.expiresAt) < now) return 'expired';
  return invite.status;
}

export function mapInvite(invite) {
  return {
    id: invite.id,
    email: invite.email,
    name: invite.name || '',
    business_name: invite.businessName || '',
    message: invite.message || '',
    status: inviteState(invite),
    expires_at: invite.expiresAt,
    sent_count: invite.sentCount,
    last_sent_at: invite.lastSentAt,
    accepted_at: invite.acceptedAt || null,
    accepted_user_id: invite.acceptedUserId || null,
    invited_by: invite.invitedBy ? invite.invitedBy.name : null,
    created_at: invite.createdAt,
  };
}

/**
 * Find a usable invite by the token from the link. Throws a clear error for
 * a wrong, used, cancelled or expired link.
 */
export async function findOpenInvite(db, token) {
  if (!token || typeof token !== 'string' || token.length > 200) {
    throw new ApiError(404, 'This invitation link is not valid. Ask the MeChitrakar team for a new one.', 'INVITE_INVALID');
  }
  const invite = await db.vendorInvite.findUnique({ where: { tokenHash: hashInviteToken(token) } });
  if (!invite) {
    throw new ApiError(404, 'This invitation link is not valid. Ask the MeChitrakar team for a new one.', 'INVITE_INVALID');
  }
  const state = inviteState(invite);
  if (state === 'accepted') {
    throw new ApiError(409, 'This invitation was already used. Sign in with your email and password.', 'INVITE_USED');
  }
  if (state === 'cancelled') {
    throw new ApiError(410, 'This invitation was cancelled. Ask the MeChitrakar team for a new one.', 'INVITE_CANCELLED');
  }
  if (state === 'expired') {
    throw new ApiError(410, 'This invitation has expired. Ask the MeChitrakar team to send it again.', 'INVITE_EXPIRED');
  }
  return invite;
}