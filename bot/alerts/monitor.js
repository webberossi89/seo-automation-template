/**
 * bot/alerts/monitor.js
 * Scheduled monitoring ; pulls fresh data and compares to previous snapshots.
 * Posts alerts to the configured alerts channel.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getClients } from '../lib/data.js';
import { pullGSCData } from '../../lib/gsc.js';
import { pullAhrefsData } from '../../lib/ahrefs.js';
import { getReportingRanges, getCurrentMonthLabel } from '../../lib/utils.js';
import { publishScheduledContent } from '../../scripts/10b-publish-scheduled.js';
import { auditSystem } from '../../scripts/14-audit-system.js';
import {
  rankingAlertEmbed,
  trafficAlertEmbed,
  alertEmbed,
  pipelineCompleteEmbed,
} from '../lib/embeds.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '../..');
const DATA_DIR = path.join(ROOT, 'data');
const SNAPSHOTS_DIR = path.join(ROOT, 'data', '.snapshots');

// Thresholds
const RANKING_CHANGE_THRESHOLD = 3;   // positions
const TRAFFIC_CHANGE_THRESHOLD = 0.15; // 15%
const DR_CHANGE_THRESHOLD = 1;         // DR points

/**
 * Read the last snapshot for comparison.
 */
function readSnapshot(clientId) {
  const file = path.join(SNAPSHOTS_DIR, `${clientId}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Save a snapshot for next comparison.
 */
function saveSnapshot(clientId, data) {
  fs.mkdirSync(SNAPSHOTS_DIR, { recursive: true });
  const file = path.join(SNAPSHOTS_DIR, `${clientId}.json`);
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

/**
 * Compare GSC keyword rankings between snapshots.
 */
function detectRankingChanges(prevQueries, currQueries) {
  if (!prevQueries?.length || !currQueries?.length) return [];

  const prevMap = {};
  for (const q of prevQueries) {
    const key = q.keys?.[0] || q.query;
    if (key) prevMap[key.toLowerCase()] = q.position;
  }

  const changes = [];
  for (const q of currQueries) {
    const key = q.keys?.[0] || q.query;
    if (!key) continue;
    const oldPos = prevMap[key.toLowerCase()];
    if (oldPos == null) continue;

    const diff = oldPos - q.position; // positive = improved (lower number = better)
    if (Math.abs(diff) >= RANKING_CHANGE_THRESHOLD) {
      changes.push({
        keyword: key,
        oldPos,
        newPos: q.position,
        diff,
        direction: diff > 0 ? 'up' : 'down',
      });
    }
  }

  return changes.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));
}

// Safe send helper ; all cron functions accept a nullable alertsChannel
// so they can run with Discord disabled. Every .send() goes through this
// so a missing channel silently no-ops instead of crashing the loop.
async function notify(alertsChannel, payload) {
  if (!alertsChannel) return;
  try {
    await alertsChannel.send(payload);
  } catch (err) {
    console.error(`[Monitor] Discord send failed: ${err.message}`);
  }
}

/**
 * Run the daily monitoring check for all active clients (GSC only ; free).
 * Runs with or without a Discord alerts channel ; Discord is purely for
 * alert delivery, not a prerequisite for the work.
 */
export async function runDailyCheck(alertsChannel) {
  const clients = await getClients();
  const activeClients = clients.filter((c) => c.active);

  console.log(`[Monitor] Running daily check (GSC) for ${activeClients.length} client(s)...`);

  for (const client of activeClients) {
    try {
      await checkClientGSC(client, alertsChannel);
    } catch (err) {
      console.error(`[Monitor] Error checking ${client.name}: ${err.message}`);
    }
  }

  // Publish any scheduled blog posts whose date has arrived ; THIS is the
  // critical per-day job. It must run regardless of Discord status.
  try {
    const { published, pending } = await publishScheduledContent();
    console.log(`[Monitor] Scheduled publish: ${published} published, ${pending} pending`);
    if (published > 0) {
      await notify(alertsChannel, `📝 Auto-published ${published} scheduled blog post(s). ${pending} still pending.`);
    }
  } catch (err) {
    console.error(`[Monitor] Scheduled publish error: ${err.message}`);
  }

  // Run the self-audit suite AFTER publish so it sees the most recent state.
  // Failures email ADMIN_ALERT_EMAIL directly via scripts/14-audit-system.js's built-in
  // alerting; no Discord dependency.
  try {
    const report = await auditSystem();
    if (report.summary.totalFailures > 0) {
      await notify(alertsChannel, `🔍 Self-audit: ${report.summary.totalFailures} failure(s) (${report.summary.critical || 0} critical) ; see email for details.`);
    }
  } catch (err) {
    console.error(`[Monitor] Self-audit error: ${err.message}`);
  }

  console.log('[Monitor] Daily check complete.');
}

/**
 * Run the weekly Ahrefs check (Mondays) ; conserves API units.
 */
export async function runWeeklyAhrefsCheck(alertsChannel) {
  const clients = await getClients();
  const activeClients = clients.filter((c) => c.active);

  console.log(`[Monitor] Running weekly Ahrefs check for ${activeClients.length} client(s)...`);

  for (const client of activeClients) {
    try {
      await checkClientAhrefs(client, alertsChannel);
    } catch (err) {
      console.error(`[Monitor] Ahrefs error for ${client.name}: ${err.message}`);
    }
  }

  console.log('[Monitor] Weekly Ahrefs check complete.');
}

/**
 * Check a single client's GSC data (free ; no API cost).
 */
async function checkClientGSC(client, alertsChannel) {
  const prevSnapshot = readSnapshot(client.id);

  try {
    const month = getCurrentMonthLabel();
    const ranges = getReportingRanges(month);
    const gscData = await pullGSCData(client, ranges);
    const monthDir = path.join(DATA_DIR, client.id, month);
    fs.mkdirSync(monthDir, { recursive: true });
    fs.writeFileSync(path.join(monthDir, 'gsc.json'), JSON.stringify(gscData, null, 2));

    // Check for ranking changes
    if (prevSnapshot?.gsc?.current?.topQueries) {
      const changes = detectRankingChanges(
        prevSnapshot.gsc.current.topQueries,
        gscData.current.topQueries,
      );
      if (changes.length) {
        await notify(alertsChannel, { embeds: [rankingAlertEmbed(client, changes)] });
      }
    }

    // Check for significant traffic changes
    if (prevSnapshot?.gsc?.current?.summary) {
      const prev = prevSnapshot.gsc.current.summary;
      const curr = gscData.current.summary;
      const clickChange = Math.abs((curr.clicks - prev.clicks) / (prev.clicks || 1));
      if (clickChange >= TRAFFIC_CHANGE_THRESHOLD) {
        await notify(alertsChannel, { embeds: [trafficAlertEmbed(client, curr, prev)] });
      }
    }

    // Update snapshot (preserve ahrefs data from weekly check)
    const snapshot = { ...prevSnapshot, gsc: gscData, gscCheckedAt: new Date().toISOString() };
    saveSnapshot(client.id, snapshot);
  } catch (err) {
    console.error(`[Monitor] GSC error for ${client.name}: ${err.message}`);
  }
}

/**
 * Check a single client's Ahrefs data (uses API units ; run weekly).
 */
async function checkClientAhrefs(client, alertsChannel) {
  const prevSnapshot = readSnapshot(client.id);

  try {
    const ahrefsData = await pullAhrefsData(client);

    // Save to data folder
    const month = getCurrentMonthLabel();
    const monthDir = path.join(DATA_DIR, client.id, month);
    fs.mkdirSync(monthDir, { recursive: true });
    fs.writeFileSync(path.join(monthDir, 'ahrefs.json'), JSON.stringify(ahrefsData, null, 2));

    // Check for DR change
    if (prevSnapshot?.ahrefs?.domainRating != null && ahrefsData.domainRating != null) {
      const drDiff = ahrefsData.domainRating - prevSnapshot.ahrefs.domainRating;
      if (Math.abs(drDiff) >= DR_CHANGE_THRESHOLD) {
        const direction = drDiff > 0 ? '📈' : '📉';
        await notify(alertsChannel, {
          embeds: [
            alertEmbed(
              client,
              `${direction} Domain Rating Change`,
              `DR: **${prevSnapshot.ahrefs.domainRating}** → **${ahrefsData.domainRating}** (${drDiff > 0 ? '+' : ''}${drDiff})`,
              drDiff > 0 ? 'success' : 'warning',
            ),
          ],
        });
      }
    }

    // Check for referring domain changes
    if (prevSnapshot?.ahrefs?.referringDomains != null && ahrefsData.referringDomains != null) {
      const rdDiff = ahrefsData.referringDomains - prevSnapshot.ahrefs.referringDomains;
      if (Math.abs(rdDiff) >= 5) {
        const direction = rdDiff > 0 ? '🔗' : '⚠️';
        await notify(alertsChannel, {
          embeds: [
            alertEmbed(
              client,
              `${direction} Referring Domains Change`,
              `Referring domains: **${prevSnapshot.ahrefs.referringDomains}** → **${ahrefsData.referringDomains}** (${rdDiff > 0 ? '+' : ''}${rdDiff})`,
              rdDiff > 0 ? 'success' : 'warning',
            ),
          ],
        });
      }
    }

    // Update snapshot (preserve gsc data from daily check)
    const snapshot = { ...prevSnapshot, ahrefs: ahrefsData, ahrefsCheckedAt: new Date().toISOString() };
    saveSnapshot(client.id, snapshot);
  } catch (err) {
    console.error(`[Monitor] Ahrefs error for ${client.name}: ${err.message}`);
  }
}

/**
 * Run the monthly pipeline for all active clients and post results.
 * Called by the cron schedule (1st of month).
 */
export async function runMonthlyPipeline(alertsChannel) {
  const { spawn } = await import('child_process');
  const clients = await getClients();
  const activeClients = clients.filter((c) => c.active);
  const month = getCurrentMonthLabel();

  console.log(`[Monitor] Monthly pipeline starting for ${activeClients.length} client(s) ; ${month}`);
  await notify(alertsChannel, `🗓️ **Monthly pipeline starting** for ${activeClients.length} client(s) ; ${month}`);

  // Helper to spawn a child script and wait for it. Captures stdout/stderr
  // so we can include tail output in Discord alerts on failure.
  const runScript = (script, clientId) => new Promise((resolve, reject) => {
    const child = spawn('node', [script, month], {
      cwd: ROOT,
      env: { ...process.env, CLIENT_ID: clientId },
      stdio: 'ignore',
    });
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${script} exited with code ${code}`));
    });
    child.on('error', reject);
  });

  for (const client of activeClients) {
    try {
      // Phase 1: Orchestrator ; scripts 01–08 (data pull, analysis, tasks, report, email)
      console.log(`[Monitor] ${client.name}: running orchestrator…`);
      await runScript('scripts/orchestrator.js', client.id);
      await notify(alertsChannel, { embeds: [pipelineCompleteEmbed(client, month, true)] });

      // Phase 2: Implement ; script 10 (auto-create blog posts, inject schema,
      // update meta based on the task list). Done automatically after the
      // orchestrator so the monthly cron is a single fire-and-forget job.
      // Failures here don't break the orchestrator results ; log and continue.
      console.log(`[Monitor] ${client.name}: running implement step…`);
      try {
        await runScript('scripts/10-implement.js', client.id);
      } catch (err) {
        console.error(`[Monitor] Implement error for ${client.name}: ${err.message}`);
        await notify(alertsChannel, `⚠️ **${client.name} ; Implement failed:** ${err.message}`);
      }

      // Post implementation summary if implement.json exists
      const implPath = path.join(DATA_DIR, client.id, month, 'implement.json');
      if (fs.existsSync(implPath)) {
        try {
          const impl = JSON.parse(fs.readFileSync(implPath, 'utf8'));
          const created = (impl.content || []).filter((c) => ['created', 'draft', 'scheduled'].includes(c.status)).length;
          const refreshed = (impl.refreshes || []).filter((r) => r.status === 'refreshed').length;
          const metaUpdated = (impl.metaUpdates || []).filter((m) => m.status === 'updated').length;
          const schemaHandled = (impl.schemaInjections || []).filter((s) => s.status === 'injected' || s.status === 'snippet_provided').length;
          const parts = [];
          if (created) parts.push(`${created} article(s) scheduled`);
          if (refreshed) parts.push(`${refreshed} page(s) refreshed`);
          if (metaUpdated) parts.push(`${metaUpdated} meta update(s)`);
          if (schemaHandled) parts.push(`${schemaHandled} schema injection(s)`);
          if (parts.length) {
            console.log(`[Monitor] ${client.name} ; Implementation: ${parts.join(', ')}`);
            await notify(alertsChannel, `📋 **${client.name} ; Implementation:** ${parts.join(', ')}`);
          }
        } catch {}
      }
    } catch (err) {
      console.error(`[Monitor] Pipeline error for ${client.name}: ${err.message}`);
      await notify(alertsChannel, { embeds: [pipelineCompleteEmbed(client, month, false)] });
    }
  }
}
