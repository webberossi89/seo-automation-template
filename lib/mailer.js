/**
 * lib/mailer.js
 * Two-step report delivery via Resend.
 *
 * Step 1 (08-review-email.js): Send PDF to the operator (reviewRecipient) for approval.
 * Step 2 (09-deliver-report.js): Send approved PDF to client (reportRecipients).
 */

import { Resend } from 'resend';
import fs from 'fs';
import path from 'path';
import 'dotenv/config';

const resend = new Resend(process.env.RESEND_API_KEY);
const FROM = process.env.RESEND_FROM_EMAIL;

/**
 * Step 1: Email the PDF to the operator for review before client delivery.
 * @param {object} clientConfig
 * @param {string} pdfPath - absolute path to the PDF
 * @param {string} monthFormatted - e.g. 'March 2026'
 */
export async function sendForReview(clientConfig, pdfPath, monthFormatted) {
  const pdfBuffer = fs.readFileSync(pdfPath);
  const filename = path.basename(pdfPath);

  const { data, error } = await resend.emails.send({
    from: FROM,
    replyTo: 'you@your-agency.com',
    to: clientConfig.reviewRecipient,
    subject: `[REVIEW] ${clientConfig.name} ; SEO Report ${monthFormatted}`,
    html: `
      <p>Hi there,</p>
      <p>The <strong>${monthFormatted}</strong> SEO report for <strong>${clientConfig.name}</strong> is ready for your review.</p>
      <p>Please check the attached PDF. When you're happy with it, run:</p>
      <pre style="background:#f4f4f4;padding:12px;border-radius:4px;">node scripts/09-deliver-report.js ${clientConfig.id}</pre>
      <p>to send it directly to the client.</p>
      <br />
      <p>; SEO System</p>
    `,
    attachments: [{ filename, content: pdfBuffer.toString('base64') }],
  });

  if (error) throw new Error(`Resend review email error: ${error.message}`);
  console.log(`  ✓ Review email → ${clientConfig.reviewRecipient} (id: ${data.id})`);
  return data;
}

/**
 * Step 2: Deliver the approved PDF to the client.
 * @param {object} clientConfig
 * @param {string} pdfPath - absolute path to the PDF
 * @param {string} monthFormatted - e.g. 'March 2026'
 */
export async function deliverToClient(clientConfig, pdfPath, monthFormatted) {
  const pdfBuffer = fs.readFileSync(pdfPath);
  const filename = path.basename(pdfPath);

  const { data, error } = await resend.emails.send({
    from: FROM,
    replyTo: 'you@your-agency.com',
    to: clientConfig.reportRecipients,
    subject: `Your SEO Report ; ${monthFormatted}`,
    html: `
      <p>Hi ${clientConfig.name},</p>
      <p>Your SEO performance report for <strong>${monthFormatted}</strong> is attached.</p>
      <p>This report covers your search visibility over the past 28 days, keyword rankings, site health, and your action plan for the month ahead. If you have any questions or would like to discuss the results, feel free to reach out.</p>
      <br />
      <p>Best,<br />The Team</p>
    `,
    attachments: [{ filename, content: pdfBuffer.toString('base64') }],
  });

  if (error) throw new Error(`Resend delivery error for ${clientConfig.name}: ${error.message}`);
  console.log(`  ✓ Report delivered → ${clientConfig.reportRecipients.join(', ')} (id: ${data.id})`);
  return data;
}

/**
 * Send a pipeline failure / partial-failure alert email to the admin.
 * Called by scripts/orchestrator.js when one or more steps fail, or when
 * a critical (data-gathering) step fails entirely.
 *
 * @param {object} opts
 * @param {string} opts.monthLabel - 'YYYY-MM'
 * @param {string} opts.summary - short headline of what happened
 * @param {Array<{step: string, error: string}>} opts.failures
 * @param {number} opts.durationSeconds
 * @param {string} [opts.to] - override recipient (default: ADMIN_ALERT_EMAIL or you@your-agency.com)
 */
export async function sendPipelineAlert({ monthLabel, summary, failures, durationSeconds, to }) {
  const recipient = to || process.env.ADMIN_ALERT_EMAIL || 'you@your-agency.com';
  const rows = failures
    .map((f) => `<tr><td style="padding:4px 12px 4px 0;font-family:monospace;white-space:nowrap;">${f.step}</td><td style="padding:4px 0;color:#b00;">${f.error.replace(/</g, '&lt;')}</td></tr>`)
    .join('');

  const { data, error } = await resend.emails.send({
    from: FROM,
    replyTo: 'you@your-agency.com',
    to: recipient,
    subject: `[SEO PIPELINE FAILURE] ${monthLabel} ; ${failures.length} step(s) failed`,
    html: `
      <p><strong>${summary}</strong></p>
      <p>Month: <code>${monthLabel}</code><br />Duration: ${durationSeconds}s<br />Failed steps: ${failures.length}</p>
      <table style="border-collapse:collapse;font-size:14px;">${rows}</table>
      <p style="color:#666;font-size:13px;margin-top:20px;">Sent by <code>scripts/orchestrator.js</code>. Check Railway logs for full stack traces.</p>
    `,
  });

  if (error) {
    console.error(`  ✗ Alert email failed: ${error.message}`);
    return null;
  }
  console.log(`  ✓ Pipeline alert sent to ${recipient} (id: ${data.id})`);
  return data;
}
