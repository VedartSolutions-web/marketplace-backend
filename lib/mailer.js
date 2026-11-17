import nodemailer from 'nodemailer';

/**
 * Sends the OTP email. With SMTP credentials configured (Resend / SendGrid /
 * Postmark / SES / Gmail all work) the mail is delivered for real. Without
 * them the code is logged to the server console so local development keeps
 * working — the API also returns it as `devCode` in that mode.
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

export async function sendOtpEmail({ to, name, code }) {
  const minutes = 10;
  const subject = `${code} is your Mechitrakar verification code`;

  const html = `
  <div style="font-family:Inter,Arial,sans-serif;background:#f4f6f8;padding:32px">
    <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #e6ebf0">
      <div style="background:#0f1720;padding:22px 28px;color:#fff">
        <span style="font-weight:800;letter-spacing:.06em;color:#ff6a1a">MECHITRAKAR</span>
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
