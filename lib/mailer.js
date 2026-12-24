import nodemailer from 'nodemailer';

/**
 * Transactional email. With SMTP credentials configured (Resend / SendGrid /
 * Postmark / SES / Gmail all work) mail is delivered for real. Without them the
 * message is logged to the server console so local development keeps working —
 * the OTP endpoint also returns the code as `devCode` in that mode.
 */
export function isMailConfigured() {
  return Boolean(process.env.SMTP_HOST);
}

let transporter = null;
function getTransporter() {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === 'true',
      auth: process.env.SMTP_USER
        ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
        : undefined,
    });
  }
  return transporter;
}

const FROM = process.env.MAIL_FROM || 'Mechitrakar Marketplace <no-reply@mechitrakar.com>';

const inr = (value) =>
  `₹${Number(value || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/** Sends one message, or logs it when SMTP is not configured. */
async function deliver({ to, subject, text, html }) {
  if (!to) return { delivered: false };
  if (!isMailConfigured()) {
    console.log(`\n[mail:dev] ${subject} -> ${to}\n${text}\n`);
    return { delivered: false };
  }
  await getTransporter().sendMail({ from: FROM, to, subject, text, html });
  return { delivered: true };
}

/** Fire-and-forget wrapper: a mail failure must never break an API request. */
export function sendInBackground(promise) {
  return Promise.resolve(promise).catch((err) => {
    console.error('[mail]', err?.message || err);
  });
}

function layout({ title, intro, rows = [], note = '', cta = null, tagline = 'Seller Central' }) {
  const rowsHtml = rows
    .map(
      (row) => `
        <tr>
          <td style="padding:8px 0;color:#8b98a4;font-size:13px;vertical-align:top">${row.label}</td>
          <td style="padding:8px 0;color:#0f1720;font-size:13px;text-align:right;font-weight:600">${row.value}</td>
        </tr>`,
    )
    .join('');

  return `
  <div style="font-family:Inter,Arial,sans-serif;background:#f4f6f8;padding:32px">
    <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #e6ebf0">
      <div style="background:#0f1720;padding:22px 28px;color:#fff">
        <span style="font-weight:800;letter-spacing:.06em;color:#ff6a1a">MeChitrakar</span>
        <span style="color:#9fb0bf;font-size:13px;margin-left:8px">${tagline}</span>
      </div>
      <div style="padding:28px">
        <h1 style="margin:0 0 10px;font-size:20px;color:#0f1720">${title}</h1>
        <p style="color:#5b6b78;font-size:14px;line-height:1.6;margin:0 0 18px">${intro}</p>
        ${
          rows.length
            ? `<table style="width:100%;border-collapse:collapse;border-top:1px solid #eef2f6">${rowsHtml}</table>`
            : ''
        }
        ${cta ? `<p style="margin:22px 0 0"><a href="${cta.href}" style="display:inline-block;background:#ff6a1a;color:#fff;text-decoration:none;padding:12px 18px;border-radius:10px;font-size:13px;font-weight:700">${cta.label}</a></p>` : ''}
        ${
          note
            ? `<p style="color:#8b98a4;font-size:12px;line-height:1.6;margin:22px 0 0">${note}</p>`
            : ''
        }
      </div>
    </div>
  </div>`;
}

export async function sendOtpEmail({ to, name, code }) {
  const minutes = 10;
  const subject = `${code} is your MeChitrakar verification code`;

  const html = `
  <div style="font-family:Inter,Arial,sans-serif;background:#f4f6f8;padding:32px">
    <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #e6ebf0">
      <div style="background:#0f1720;padding:22px 28px;color:#fff">
        <span style="font-weight:800;letter-spacing:.06em;color:#ff6a1a">MeChitrakar</span>
        <span style="color:#9fb0bf;font-size:13px;margin-left:8px">Seller Central</span>
      </div>
      <div style="padding:28px">
        <h1 style="margin:0 0 10px;font-size:20px;color:#0f1720">Verify your email</h1>
        <p style="color:#5b6b78;font-size:14px;line-height:1.6;margin:0 0 20px">
          Hi ${name || 'there'}, use the code below to finish creating your seller account.
          It expires in ${minutes} minutes.
        </p>
        <div style="font-size:34px;font-weight:800;letter-spacing:.35em;color:#0f1720;background:#fff4ec;border:1px dashed #ffb98c;border-radius:12px;padding:18px;text-align:center">
          ${code}
        </div>
        <p style="color:#8b98a4;font-size:12px;line-height:1.6;margin:22px 0 0">
          If you did not request this, you can safely ignore this email.
        </p>
      </div>
    </div>
  </div>`;

  if (!isMailConfigured()) {
    console.log(`\n[mail:dev] OTP for ${to} is ${code} (SMTP not configured)\n`);
    return { delivered: false };
  }

  await getTransporter().sendMail({
    from: FROM,
    to,
    subject,
    text: `Your Mechitrakar verification code is ${code}. It expires in ${minutes} minutes.`,
    html,
  });
  return { delivered: true };
}

/** Sent once the email code is confirmed — the account is now usable. */
export async function sendWelcomeEmail({ to, name }) {
  const first = String(name || 'there').split(' ')[0];
  return deliver({
    to,
    subject: 'Welcome to Mechitrakar Seller Central',
    text: `Hi ${first}, your seller account is verified. Next step: complete your seller profile, then add your products.`,
    html: layout({
      title: 'Your seller account is verified',
      intro: `Hi ${first}, welcome aboard. Your email is confirmed, so you can sign in and start setting up your store.`,
      rows: [
        { label: 'Step 1', value: 'Complete your seller profile' },
        { label: 'Step 2', value: 'Add your products' },
        { label: 'Step 3', value: 'Our team publishes them to Marketplace' },
      ],
      note: 'Products you add are synced to our Marketplace store and go live on the sales channel once an admin publishes them.',
    }),
  });
}

export async function sendProfileCompleteEmail({ to, name, businessName }) {
  const label = businessName || name || 'your store';
  return deliver({
    to,
    subject: 'Your MeChitrakar seller profile is complete',
    text: `Hi ${name || 'there'}, ${label} is verified and ready to sell. You can add products now.`,
    html: layout({
      title: 'Profile complete — you are ready to sell',
      intro: `Hi ${name || 'there'}, ${label} has all the details we need. Your products can now go live on the marketplace.`,
      rows: [
        { label: 'Store', value: label },
        { label: 'Status', value: 'Verified' },
      ],
      note: 'Add products from Seller Central. They are synced to Marketplace automatically and published to the sales channel by our team.',
    }),
  });
}

/** One email per seller per order: only their lines, and what they will earn. */
export async function sendSellerOrderEmail({ to, name, order, items, payout }) {
  const first = String(name || 'there').split(' ')[0];
  const itemLines = items
    .map((item) => `${item.quantity} × ${item.title} (SKU ${item.sku})`)
    .join('\n');
  const rows = [
    { label: 'Order', value: `#${order.number}` },
    ...items.map((item) => ({
      label: `${item.quantity} × ${item.title}`,
      value: inr(item.unit_price * item.quantity),
    })),
    { label: 'Your payout', value: inr(payout) },
  ];
  if (order.fulfillment_by === 'seller') rows.push({ label: 'Fulfilment', value: 'You pack and ship' });
  if (order.city) rows.push({ label: 'Ship to', value: order.city });

  return deliver({
    to,
    subject: `New order #${order.number} for your products`,
    text: `Hi ${first}, order #${order.number} includes your products.\n${itemLines}\nYour payout: ${inr(payout)}.${
      order.fulfillment_by === 'seller' ? '\nYou are fulfilling this order — please pack and dispatch it.' : ''
    }`,
    html: layout({
      title: `New order #${order.number}`,
      intro: `Hi ${first}, a customer just bought your products. Here is what the order includes for you.`,
      rows,
      note:
        order.fulfillment_by === 'seller'
          ? 'This order is fulfilled by you. Open Seller Central → Orders to download the packing slip and update the status.'
          : 'This order is fulfilled by MeChitrakar. You only need to track the payout.',
    }),
  });
}

export async function sendPayoutEmail({ to, name, payout }) {
  const first = String(name || 'there').split(' ')[0];
  const rows = [
    { label: 'Amount', value: inr(payout.amount) },
    { label: 'Order', value: `#${payout.order_number}` },
    ...(payout.reference ? [{ label: 'Reference', value: payout.reference }] : []),
    { label: 'Status', value: 'Paid' },
  ];
  return deliver({
    to,
    subject: `Payout of ${inr(payout.amount)} sent`,
    text: `Hi ${first}, we have sent your payout of ${inr(payout.amount)} for order #${payout.order_number}.${
      payout.reference ? ` Reference: ${payout.reference}.` : ''
    }`,
    html: layout({
      title: 'Your payout has been sent',
      intro: `Hi ${first}, the payout for your sale on order #${payout.order_number} is on its way to your registered bank account.`,
      rows,
      note: 'Bank transfers can take up to 2 working days to reflect. Quote the reference if you need to reconcile it.',
    }),
  });
}

const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Tells the seller why the admin rejected their listing and how to resubmit it. */
export async function sendProductRejectedEmail({ to, name, title, sku, reason }) {
  const first = String(name || 'there').split(' ')[0];
  return deliver({
    to,
    subject: `Your product “${title}” was not approved`,
    text: `Hi ${first}, your product "${title}"${sku ? ` (SKU ${sku})` : ''} was not approved.\n\nReason: ${reason}\n\nFix it in Seller Central > Products and save it again to send it back for review.`,
    html: layout({
      title: 'Your product was not approved',
      intro: `Hi ${escapeHtml(first)}, our team reviewed your listing and could not approve it yet.`,
      rows: [
        { label: 'Product', value: escapeHtml(title) },
        ...(sku ? [{ label: 'SKU', value: escapeHtml(sku) }] : []),
        { label: 'Reason', value: escapeHtml(reason).replace(/\n/g, '<br>') },
      ],
      note: 'Open Seller Central → Products, edit the product to fix this, and save it. Saving sends it back to us for review.',
    }),
  });
}

/** Customer: their order (or the part one seller ships) is packed. */
export async function sendOrderPackedEmail({ to, name, orderNumber, items = [], partial = false }) {
  const first = String(name || 'there').split(' ')[0];
  const list = items.map((i) => `${i.quantity} × ${i.title}`);
  const trackUrl = process.env.TRACK_ORDER_URL ? String(process.env.TRACK_ORDER_URL).trim() : '';
  return deliver({
    to,
    subject: `Your order ${orderNumber} is packed`,
    text: `Hi ${first}, ${partial ? 'part of your order' : 'your order'} ${orderNumber} is packed and will be handed to the courier soon.\n\n${list.join('\n')}\n\nWe will email you the tracking details when it ships.${trackUrl ? `\nTrack your order: ${trackUrl}` : ''}\n\nThank you for shopping with MeChitrakar.`,
    html: layout({
      title: partial ? 'Part of your order is packed' : 'Your order is packed',
      intro: `Hi ${escapeHtml(first)}, ${partial ? 'some items from' : ''} your order <strong>${escapeHtml(orderNumber)}</strong> ${partial ? 'are' : 'is'} packed and will be handed to the courier soon.`,
      rows: [
        { label: 'Order', value: escapeHtml(orderNumber) },
        { label: partial ? 'Packed items' : 'Items', value: list.map(escapeHtml).join('<br>') || '—' },
      ],
      tagline: 'shop.mechitrakar.com',
      ...(trackUrl ? { cta: { label: 'Track your order', href: escapeHtml(trackUrl) } } : {}),
      note: 'We will email you the courier and tracking number as soon as it ships. Thank you for shopping with MeChitrakar.',
    }),
  });
}

/** Seller: their banner was approved (now live) or rejected with a reason. */
export async function sendBannerReviewedEmail({ to, name, title, approved, reason }) {
  const first = String(name || 'there').split(' ')[0];
  return deliver({
    to,
    subject: approved ? `Your banner “${title}” is live` : `Your banner “${title}” was not approved`,
    text: approved
      ? `Hi ${first}, your banner "${title}" was approved and now shows on mechitrakar.com.`
      : `Hi ${first}, your banner "${title}" was not approved.\n\nReason: ${reason}\n\nEdit it in Seller Central > Profile > Store banners and save it to send it for review again.`,
    html: layout({
      title: approved ? 'Your banner is live' : 'Your banner was not approved',
      intro: approved
        ? `Hi ${escapeHtml(first)}, your banner <strong>${escapeHtml(title)}</strong> was approved and now shows on mechitrakar.com.`
        : `Hi ${escapeHtml(first)}, our team could not approve your banner yet.`,
      rows: approved
        ? [{ label: 'Banner', value: escapeHtml(title) }]
        : [
            { label: 'Banner', value: escapeHtml(title) },
            { label: 'Reason', value: escapeHtml(reason).replace(/\n/g, '<br>') },
          ],
      note: approved
        ? 'Editing the banner sends it for review again.'
        : 'Open Seller Central → Profile → Store banners, fix the banner and save it to send it for review again.',
    }),
  });
}