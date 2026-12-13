import nodemailer from 'nodemailer';
import { env } from '../config/env.js';
import { logger } from './logger.js';

/**
 * Outgoing email. Providers, in order of preference:
 *   BREVO_API_KEY / RESEND_API_KEY → HTTPS API (works where SMTP ports are blocked, e.g. Render)
 *   SMTP_HOST (+ SMTP_USER / SMTP_PASS) → any SMTP server (Gmail app password, Zoho, …)
 *   nothing → development only: the email is printed to the log so the link can be clicked from the terminal.
 * MAIL_FROM must be an address/domain the provider has verified, e.g. "MinyMask <you@gmail.com>".
 */
const smtp = env.SMTP_HOST
  ? nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT ?? 587,
      secure: (env.SMTP_PORT ?? 587) === 465,
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
    })
  : null;

export const mailProvider = env.BREVO_API_KEY ? 'brevo' : env.RESEND_API_KEY ? 'resend' : smtp ? 'smtp' : 'log';
if (mailProvider === 'log' && env.NODE_ENV === 'production') {
  logger.warn('No email provider configured (BREVO_API_KEY / RESEND_API_KEY / SMTP_HOST) — verification and reset emails will NOT be delivered');
}

function parseFrom(from: string) {
  const m = from.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  return m ? { name: m[1] || 'MinyMask', email: m[2] } : { name: 'MinyMask', email: from.trim() };
}

/** Sends an email. Returns true when the provider accepted it. Never throws. */
export async function sendMail(to: string, subject: string, text: string, html?: string): Promise<boolean> {
  try {
    if (mailProvider === 'brevo') {
      const r = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': env.BREVO_API_KEY!, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sender: parseFrom(env.MAIL_FROM), to: [{ email: to }], subject, textContent: text, ...(html ? { htmlContent: html } : {}) }),
      });
      if (!r.ok) throw new Error(`Brevo ${r.status}: ${(await r.text()).slice(0, 300)}`);
      return true;
    }
    if (mailProvider === 'resend') {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from: env.MAIL_FROM, to: [to], subject, text, ...(html ? { html } : {}) }),
      });
      if (!r.ok) throw new Error(`Resend ${r.status}: ${(await r.text()).slice(0, 300)}`);
      return true;
    }
    if (smtp) {
      await smtp.sendMail({ from: env.MAIL_FROM, to, subject, text, html });
      return true;
    }
    logger.info({ to, subject }, `📧 [mail:dev] ${subject}\n${text}`);
    return env.NODE_ENV !== 'production';
  } catch (err) {
    logger.error({ err, to, subject }, 'Failed to send email');
    return false;
  }
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
/** Simple, client-safe HTML email with one button. */
function layout(title: string, intro: string, button: { label: string; url: string } | null, outro: string) {
  return `<!doctype html><html><body style="margin:0;background:#f4f4f7;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1f2937">
<table width="100%" cellpadding="0" cellspacing="0" style="padding:32px 12px"><tr><td align="center">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:16px;padding:32px">
<tr><td style="font-size:20px;font-weight:700;padding-bottom:12px">${esc(title)}</td></tr>
<tr><td style="font-size:15px;line-height:1.6;color:#4b5563;padding-bottom:24px">${esc(intro)}</td></tr>
${button ? `<tr><td align="center" style="padding-bottom:24px"><a href="${esc(button.url)}" style="display:inline-block;background:#5b4cf0;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 28px;border-radius:999px">${esc(button.label)}</a></td></tr>
<tr><td style="font-size:12px;color:#9ca3af;padding-bottom:16px;word-break:break-all">Or open this link: ${esc(button.url)}</td></tr>` : ''}
<tr><td style="font-size:13px;color:#6b7280">${esc(outro)}</td></tr>
</table><p style="font-size:12px;color:#9ca3af">MinyMask</p></td></tr></table></body></html>`;
}

export const mailTemplates = {
  verify: (link: string) => ({
    subject: 'Verify your MinyMask email',
    text: `Welcome to MinyMask!\n\nConfirm your email address by opening this link (valid 24h):\n${link}\n\nIf you didn't sign up, ignore this email.`,
    html: layout('Confirm your email', 'Welcome to MinyMask! Confirm your email address to start posting, commenting and messaging. The link is valid for 24 hours.', { label: 'Verify email', url: link }, "If you didn't sign up, you can ignore this email."),
  }),
  reset: (link: string) => ({
    subject: 'Reset your MinyMask password',
    text: `Someone requested a password reset for your MinyMask account.\n\nReset it here (valid 1h):\n${link}\n\nIf this wasn't you, you can ignore this email — your password won't change.`,
    html: layout('Reset your password', 'Someone requested a password reset for your MinyMask account. The link is valid for 1 hour.', { label: 'Reset password', url: link }, "If this wasn't you, ignore this email — your password won't change."),
  }),
  newDevice: (when: string, ua: string) => ({
    subject: 'New sign-in to your MinyMask account',
    text: `We noticed a sign-in from a new device at ${when}.\nDevice: ${ua}\n\nIf this was you, no action is needed. Otherwise, reset your password and revoke sessions from Settings → Security.`,
    html: layout('New sign-in to your account', `We noticed a sign-in from a new device at ${when}. Device: ${ua}`, null, 'If this was you, no action is needed. Otherwise, reset your password and sign out other sessions from Settings → Security.'),
  }),
};
