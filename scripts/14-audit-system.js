/**
 * scripts/14-audit-system.js
 * Run the self-audit suite and alert on failures.
 *
 * Usage:
 *   node scripts/14-audit-system.js            # current month
 *   node scripts/14-audit-system.js 2026-04   # specific month
 *
 * Intended to run daily via bot cron at 7:30am UTC (after the publish
 * step at 7am). Writes data/_audit.json for the dashboard and emails
 * you@your-agency.com on any failure.
 */

import 'dotenv/config';
import path from 'path';
import { clients } from '../config/clients.js';
import { getCurrentMonthLabel } from '../lib/utils.js';
import { runSystemAudit, saveAuditReport, formatAuditSummary } from '../lib/system-audit.js';
import { Resend } from 'resend';

const monthLabel = process.argv[2] || getCurrentMonthLabel();

async function sendAuditAlert(report) {
  if (!process.env.RESEND_API_KEY || !process.env.RESEND_FROM_EMAIL) {
    console.warn('[audit] RESEND_API_KEY or RESEND_FROM_EMAIL not set ; skipping alert email');
    return;
  }
  const resend = new Resend(process.env.RESEND_API_KEY);
  const summaryText = formatAuditSummary(report);
  const subject = `[SEO AUDIT] ${report.summary.totalFailures} failure(s) ; ${report.summary.critical || 0} critical`;

  // Build HTML rows for every failed check
  const htmlRows = [];
  for (const c of report.globalChecks.filter((x) => !x.pass)) {
    htmlRows.push(`<tr><td>global</td><td>${c.id}</td><td>${c.severity || '?'}</td><td>${c.issue}</td><td>${(c.details || []).join('<br>')}</td><td>${c.remediation || ''}</td></tr>`);
  }
  for (const [clientId, checks] of Object.entries(report.perClient)) {
    for (const c of checks.filter((x) => !x.pass)) {
      htmlRows.push(`<tr><td>${clientId}</td><td>${c.id}</td><td>${c.severity || '?'}</td><td>${c.issue}</td><td>${(c.details || []).join('<br>')}</td><td>${c.remediation || ''}</td></tr>`);
    }
  }
  const html = `
    <p>Daily self-audit found <strong>${report.summary.totalFailures} failure(s)</strong> on ${report.generatedAt}.</p>
    <table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-size:13px">
      <tr style="background:#f0f0f0"><th>Scope</th><th>Check</th><th>Severity</th><th>Issue</th><th>Details</th><th>Remediation</th></tr>
      ${htmlRows.join('\n')}
    </table>
    <pre style="background:#f8f8f8;padding:12px;margin-top:20px;font-family:monospace;font-size:12px">${summaryText}</pre>
  `;

  try {
    const { data, error } = await resend.emails.send({
      from: process.env.RESEND_FROM_EMAIL,
      replyTo: 'you@your-agency.com',
      to: process.env.ADMIN_ALERT_EMAIL || 'you@your-agency.com',
      subject,
      html,
    });
    if (error) throw new Error(error.message);
    console.log(`[audit] alert sent to ${process.env.ADMIN_ALERT_EMAIL || 'you@your-agency.com'} (id: ${data.id})`);
  } catch (err) {
    console.error(`[audit] alert email failed: ${err.message}`);
  }
}

async function run() {
  console.log(`\nSystem Audit ; ${monthLabel}\n`);
  const report = await runSystemAudit(clients, monthLabel);
  const savedPath = saveAuditReport(report);
  console.log(formatAuditSummary(report));
  console.log(`\n[audit] report saved to ${savedPath}`);
  if (report.summary.totalFailures > 0) {
    await sendAuditAlert(report);
  }
  return report;
}

export { run as auditSystem };

// Invoke only when called directly. Uses pathToFileURL so the comparison
// works even when the project path contains spaces (URL-encoded in
// import.meta.url but raw in process.argv[1]).
import { pathToFileURL } from 'url';
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  run();
}
