/**
 * scripts/orchestrator.js
 * Full automated pipeline ; runs scripts 01–08 in order for all active clients.
 * Script 09 (client delivery) is intentionally excluded ; the operator runs that manually after review.
 *
 * Pipeline steps are tagged with a `critical` flag. Failures in critical steps
 * (data-gathering: GSC, Ahrefs, crawl, analysis) abort the pipeline because
 * downstream steps would produce bad output. Non-critical failures are
 * collected and continue.
 *
 * Every run ends by either:
 *   - logging "success" and exiting 0, OR
 *   - sending a failure-alert email to ADMIN_ALERT_EMAIL and
 *     exiting non-zero if any critical step failed.
 *
 * Usage:
 *   node scripts/orchestrator.js            # uses current month
 *   node scripts/orchestrator.js 2026-03    # specific month
 *
 * Scheduling (Railway cron):
 *   0 7 1 * *   node scripts/orchestrator.js   # 7am on the 1st of each month
 */

import { execSync } from 'child_process';
import { getCurrentMonthLabel } from '../lib/utils.js';
import { runValidation } from '../lib/validate.js';
import { sendPipelineAlert } from '../lib/mailer.js';
import { clients } from '../config/clients.js';
import 'dotenv/config';

const monthLabel = process.argv[2] || getCurrentMonthLabel();

// Steps tagged with `critical: true` abort the pipeline on failure. Downstream
// steps depend on their output, so continuing past a critical failure
// produces reports built on missing or stale data.
const STEPS = [
  { script: '01-pull-gsc.js',        label: 'Pull GSC data',          critical: true  },
  { script: '01b-fetch-gbp.js',      label: 'Fetch GBP reviews',      critical: false },
  { script: '02-pull-ahrefs.js',     label: 'Pull Ahrefs data',       critical: true  },
  { script: '03-crawl-technical.js', label: 'Run technical crawl',    critical: true  },
  { script: '03b-fetch-content.js',  label: 'Fetch site content',     critical: false },
  { script: '02c-money-keyword-serp.js', label: 'Money-keyword SERP intel', critical: false },
  { script: '04-analyze.js',         label: 'AI analysis',            critical: true  },
  { script: '05-build-tasks.js',     label: 'Save task list',         critical: true  },
  { script: '06-retrospective.js',   label: 'Retrospective review',   critical: false },
  { script: '07-generate-report.js', label: 'Generate PDF reports',   critical: false },
  { script: '08-review-email.js',    label: 'Send review emails',     critical: false },
];

function banner(text) {
  const line = '═'.repeat(text.length + 4);
  console.log(`\n╔${line}╗`);
  console.log(`║  ${text}  ║`);
  console.log(`╚${line}╝\n`);
}

async function run() {
  const clientId = process.env.CLIENT_ID;
  banner(`SEO System ; ${monthLabel}${clientId ? ` ; ${clientId}` : ''}`);

  // Manual-mode clients are excluded from the monthly cron. They run on
  // demand via scripts/run-manual-client.js because they lack Ahrefs
  // access + their "implementation" is a todo document the operator
  // hands to Claude Code, not auto-PRs.
  const manualClients = clients.filter((c) => c.mode === 'manual' && c.active !== false);
  if (manualClients.length) {
    console.log(`Skipping ${manualClients.length} manual-mode client(s) ; these run on demand:`);
    for (const c of manualClients) console.log(`  - ${c.id}`);
    console.log('');
  }

  if (!runValidation('pipeline', clients)) {
    console.error('✗ Pre-flight checks failed. Fix errors above before running.\n');
    process.exit(1);
  }

  const startTime = Date.now();
  const failures = [];
  let aborted = false;
  let abortReason = null;

  for (let i = 0; i < STEPS.length; i++) {
    const { script, label, critical } = STEPS[i];
    const stepNum = String(i + 1).padStart(2, '0');
    console.log(`\n[${stepNum}/${STEPS.length}] ${label}${critical ? ' (critical)' : ''}`);
    console.log('─'.repeat(40));

    try {
      execSync(`node scripts/${script} ${monthLabel}`, {
        stdio: 'inherit',
        cwd: process.cwd(),
      });
    } catch (err) {
      const errMsg = (err.message || 'unknown error').split('\n')[0].slice(0, 200);
      failures.push({ step: `${stepNum} ${label}`, error: errMsg, critical });

      if (critical) {
        console.error(`\n✗ Critical step failed: ${label}`);
        console.error(`  Aborting pipeline ; downstream steps depend on this data.\n`);
        aborted = true;
        abortReason = `Critical step ${stepNum} (${label}) failed: ${errMsg}`;
        break;
      } else {
        console.error(`\n✗ Non-critical step failed: ${label} ; continuing.`);
      }
    }
  }

  const elapsed = Math.round((Date.now() - startTime) / 1000);
  banner(`Pipeline ${aborted ? 'Aborted' : 'Complete'} ; ${elapsed}s`);

  if (failures.length === 0) {
    console.log(`✓ All steps completed successfully.\n`);
    console.log('Next step: Review the emailed PDF, then run:');
    console.log(`  node scripts/09-deliver-report.js [client-id]\n`);
    process.exit(0);
  }

  // Report failures both to stdout and via email alert.
  console.log(`⚠ ${failures.length} step(s) failed${aborted ? ' (pipeline aborted)' : ''}.`);
  for (const f of failures) {
    console.log(`  - ${f.step}${f.critical ? ' [CRITICAL]' : ''}: ${f.error}`);
  }
  console.log('');

  try {
    await sendPipelineAlert({
      monthLabel,
      summary: aborted
        ? `Pipeline aborted: ${abortReason}`
        : `Pipeline completed with ${failures.length} non-critical failure(s) ; reports may be incomplete.`,
      failures,
      durationSeconds: elapsed,
    });
  } catch (alertErr) {
    console.error(`✗ Could not send alert email: ${alertErr.message}`);
  }

  process.exit(aborted ? 1 : 0);
}

run().catch(async (err) => {
  console.error(`\n✗ Orchestrator crashed: ${err.message}`);
  try {
    await sendPipelineAlert({
      monthLabel,
      summary: `Orchestrator crashed before pipeline could complete.`,
      failures: [{ step: 'orchestrator', error: err.message, critical: true }],
      durationSeconds: 0,
    });
  } catch {}
  process.exit(1);
});
