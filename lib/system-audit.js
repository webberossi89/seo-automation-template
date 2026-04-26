/**
 * lib/system-audit.js
 * Self-audit suite. Catches the recurring class of silent-drift bugs this
 * pipeline has historically shipped ; where expected state (schedule,
 * dashboard, committed files) and actual state (live site, volume data,
 * sitemap) diverge without any loud error.
 *
 * Each check is a function that receives { clientConfig, monthLabel,
 * fetchers } and returns { pass, severity, issue, details, remediation }.
 * Checks never throw; failures are reported as structured data so the
 * audit keeps running past a broken check.
 *
 * Designed to run daily via the bot cron (after the publish step) and
 * surface failures via email alert + dashboard widget.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '../data');
const SCHEDULES_DIR = path.join(__dirname, '../schedules');

// --------------------------------------------------------------------------
// Primitives
// --------------------------------------------------------------------------

const USER_AGENT = 'Mozilla/5.0 (compatible; SEO-System-AuditBot/1.0)';
const FETCH_TIMEOUT_MS = 10000;

async function headOrGet(url, method = 'HEAD') {
  try {
    const res = await fetch(url, {
      method,
      headers: { 'User-Agent': USER_AGENT },
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    return { ok: res.ok, status: res.status, location: res.headers.get('location') };
  } catch (err) {
    return { ok: false, status: 0, error: err.message };
  }
}

async function fetchText(url) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    return { ok: res.ok, status: res.status, text: res.ok ? await res.text() : '' };
  } catch (err) {
    return { ok: false, status: 0, text: '', error: err.message };
  }
}

function loadJSON(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function hoursAgo(iso) {
  if (!iso) return Infinity;
  return (Date.now() - new Date(iso).getTime()) / (1000 * 60 * 60);
}

// --------------------------------------------------------------------------
// Individual checks ; each returns an object, never throws
// --------------------------------------------------------------------------

/**
 * Check 1: any post with publishDate in the past should have status
 * 'published' (or 'error' with retries expected). 'pending' past its date
 * means the daily cron isn't running, the branch vanished, or the
 * schedule write was lost.
 */
async function scheduledPostsReality({ clientConfig, monthLabel }) {
  const dataPath = path.join(DATA_DIR, clientConfig.id, monthLabel, 'content-schedule.json');
  const schedule = loadJSON(dataPath);
  if (!schedule?.posts?.length) {
    return { pass: true, severity: 'info', issue: 'no-schedule-yet' };
  }
  const today = todayIso();
  const overdue = schedule.posts.filter(
    (p) => p.status === 'pending' && p.publishDate && p.publishDate < today,
  );
  if (!overdue.length) return { pass: true };
  return {
    pass: false,
    severity: 'high',
    issue: `${overdue.length} post(s) past publishDate still pending`,
    details: overdue.map((p) => `${p.slug} (due ${p.publishDate})`).slice(0, 5),
    remediation: 'Check bot/cron is running and GITHUB_TOKEN is valid; manually trigger `node scripts/10b-publish-scheduled.js`.',
  };
}

/**
 * Check 2: every published post URL should return 200. A 404 means the
 * deploy rolled back, the branch was deleted without merging, or there's
 * a Vercel build failure the system didn't catch.
 */
async function publishedPostsLive({ clientConfig, monthLabel }) {
  const dataPath = path.join(DATA_DIR, clientConfig.id, monthLabel, 'content-schedule.json');
  const schedule = loadJSON(dataPath);
  const published = (schedule?.posts || []).filter((p) => p.status === 'published' && p.url);
  if (!published.length) return { pass: true };

  const results = await Promise.all(
    published.map(async (p) => ({ post: p, probe: await headOrGet(p.url, 'HEAD') })),
  );
  const broken = results.filter((r) => !r.probe.ok && r.probe.status !== 301 && r.probe.status !== 302 && r.probe.status !== 307 && r.probe.status !== 308);
  if (!broken.length) return { pass: true };
  return {
    pass: false,
    severity: 'critical',
    issue: `${broken.length} published post(s) returning non-200`,
    details: broken.map((b) => `${b.post.slug} → ${b.probe.status || 'err'}`).slice(0, 5),
    remediation: 'Check Vercel build logs; ensure post page.tsx exists on main; redeploy if necessary.',
  };
}

/**
 * Check 3: published posts should appear on the /blog listing page on the
 * live site. If they're merged but not in the listing, updateListingAfterPublish
 * failed silently.
 */
async function publishedPostsInListing({ clientConfig, monthLabel }) {
  const dataPath = path.join(DATA_DIR, clientConfig.id, monthLabel, 'content-schedule.json');
  const schedule = loadJSON(dataPath);
  const published = (schedule?.posts || []).filter((p) => p.status === 'published' && p.slug);
  if (!published.length) return { pass: true };

  const blogDir = clientConfig.nextjs?.blogDir || 'blog';
  const baseUrl = `https://www.${clientConfig.domain.replace(/^www\./, '')}`;
  const res = await fetchText(`${baseUrl}/${blogDir}`);
  if (!res.ok) {
    return {
      pass: false,
      severity: 'high',
      issue: `blog listing page ${baseUrl}/${blogDir} returned ${res.status}`,
      remediation: 'Check Vercel deploy; listing page may have build errors.',
    };
  }
  const missing = published.filter((p) => !res.text.includes(`/${blogDir}/${p.slug}`));
  if (!missing.length) return { pass: true };
  return {
    pass: false,
    severity: 'high',
    issue: `${missing.length} published post(s) missing from blog listing`,
    details: missing.map((p) => p.slug).slice(0, 5),
    remediation: 'updateListingAfterPublish silently failed. Re-run 10b with --force or manually add the entries.',
  };
}

/**
 * Check 4: sitemap URLs should all be canonical (no 3XX). This was the
 * big bug on 2026-04-23.
 */
async function sitemapNoRedirects({ clientConfig }) {
  const baseUrl = `https://www.${clientConfig.domain.replace(/^www\./, '')}`;
  const sitemap = await fetchText(`${baseUrl}/sitemap.xml`);
  if (!sitemap.ok) return { pass: true, severity: 'info', issue: 'no-sitemap' };
  const locs = [...sitemap.text.matchAll(/<loc>\s*([^<]+)\s*<\/loc>/gi)].map((m) => m[1].trim());
  if (!locs.length) return { pass: true };

  // Sample 10 URLs to keep the check cheap
  const sample = locs.length <= 10 ? locs : locs.filter((_, i) => i % Math.ceil(locs.length / 10) === 0).slice(0, 10);
  const probes = await Promise.all(sample.map((u) => headOrGet(u, 'HEAD').then((p) => ({ url: u, probe: p }))));
  const redirects = probes.filter(({ probe }) => probe.status >= 300 && probe.status < 400);
  if (!redirects.length) return { pass: true };
  return {
    pass: false,
    severity: 'high',
    issue: `${redirects.length}/${sample.length} sampled sitemap URLs return 3XX redirects`,
    details: redirects.map((r) => `${r.url} → ${r.probe.status}`).slice(0, 5),
    remediation: 'Sitemap emits non-canonical URLs (usually missing www or trailing-slash mismatch). Update sitemap.ts BASE URL.',
  };
}

/**
 * Check 5: listing-card summaries shouldn't be truncated. The apostrophe
 * regex bug produced summary="What" on recent posts.
 */
async function summaryNotTruncated({ clientConfig }) {
  const baseUrl = `https://www.${clientConfig.domain.replace(/^www\./, '')}`;
  const blogDir = clientConfig.nextjs?.blogDir || 'blog';
  const res = await fetchText(`${baseUrl}/${blogDir}`);
  if (!res.ok) return { pass: true, severity: 'info', issue: 'blog-listing-unreachable' };

  // Heuristic: any summary field that's <= 15 chars suggests truncation.
  const summaryMatches = [...res.text.matchAll(/summary:\s*["']([^"']{1,15})["']/g)];
  if (!summaryMatches.length) return { pass: true };
  return {
    pass: false,
    severity: 'medium',
    issue: `${summaryMatches.length} listing summar(ies) look truncated (<=15 chars)`,
    details: summaryMatches.map((m) => `"${m[1]}"`).slice(0, 5),
    remediation: 'Likely apostrophe regex bug in updateListingAfterPublish. Verify lib/nextjs.js uses the quoted-string matcher.',
  };
}

/**
 * Check 6: meta descriptions on live pages should be 110-165 chars
 * (Ahrefs min 110, Google display cap ~160). This catches the
 * over-trimming bug.
 */
async function metaDescInRange({ clientConfig }) {
  const baseUrl = `https://www.${clientConfig.domain.replace(/^www\./, '')}`;
  // Sample homepage + up to 3 blog posts from sitemap
  const sitemap = await fetchText(`${baseUrl}/sitemap.xml`);
  const locs = sitemap.ok
    ? [...sitemap.text.matchAll(/<loc>\s*([^<]+)\s*<\/loc>/gi)].map((m) => m[1].trim()).slice(0, 8)
    : [baseUrl];
  if (!locs.length) return { pass: true };

  const out = [];
  for (const url of locs) {
    const page = await fetchText(url);
    if (!page.ok) continue;
    const descMatch = page.text.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i);
    if (!descMatch) continue;
    const len = descMatch[1].length;
    if (len < 110 || len > 165) {
      out.push({ url, len });
    }
  }
  if (!out.length) return { pass: true };
  return {
    pass: false,
    severity: 'medium',
    issue: `${out.length} sampled page(s) with meta description out of range (110-165 chars)`,
    details: out.map((o) => `${o.url} ; ${o.len}ch`).slice(0, 5),
    remediation: 'Likely content-writer trim or codemod miscalibration. Review lib/auto-fix-technical.js MIN_DESC / MAX_DESC.',
  };
}

/**
 * Check 7: the daily publish cron should have run within the last 36
 * hours. We infer from the schedule file's updatedAt timestamp.
 */
async function cronRanRecently({ clientConfig, monthLabel }) {
  const dataPath = path.join(DATA_DIR, clientConfig.id, monthLabel, 'content-schedule.json');
  const schedule = loadJSON(dataPath);
  const hasPendingPost = (schedule?.posts || []).some(
    (p) => p.status === 'pending' && p.publishDate && p.publishDate <= todayIso(),
  );
  // Only flag if there's actually pending work ; otherwise an idle cron is fine
  if (!schedule?.updatedAt) return { pass: true, severity: 'info', issue: 'no-timestamp' };
  const hours = hoursAgo(schedule.updatedAt);
  if (!hasPendingPost && hours < 168) return { pass: true }; // a week is fine if nothing pending
  if (hasPendingPost && hours > 36) {
    return {
      pass: false,
      severity: 'critical',
      issue: `daily cron appears stale ; schedule updated ${Math.round(hours)}h ago with pending work`,
      remediation: 'Check Railway: bot/index.js should be running; verify node-cron schedule is registered at module load.',
    };
  }
  return { pass: true };
}

/**
 * Check 8: required env vars. The pipeline silently fails when any of
 * these are missing on Railway.
 */
async function envVarsPresent() {
  const required = [
    'ANTHROPIC_API_KEY',
    'AHREFS_API_KEY',
    'DATAFORSEO_LOGIN',
    'DATAFORSEO_PASSWORD',
    'RESEND_API_KEY',
    'GITHUB_TOKEN',
  ];
  const optional = ['PSI_API_KEY', 'DISCORD_BOT_TOKEN'];
  const missing = required.filter((k) => !process.env[k]);
  if (!missing.length) {
    const missingOptional = optional.filter((k) => !process.env[k]);
    return missingOptional.length
      ? { pass: true, severity: 'info', issue: `optional missing: ${missingOptional.join(', ')}` }
      : { pass: true };
  }
  return {
    pass: false,
    severity: 'critical',
    issue: `${missing.length} required env var(s) missing`,
    details: missing,
    remediation: 'Set in Railway service variables; redeploy.',
  };
}

/**
 * Check 9: the volume schedule should be the same age or newer than the
 * committed seed. If data/ is older, the read-preference bug from PR #21
 * may have regressed or the volume was reset.
 */
async function dataScheduleFresher({ clientConfig, monthLabel }) {
  const dataPath = path.join(DATA_DIR, clientConfig.id, monthLabel, 'content-schedule.json');
  const committedPath = path.join(SCHEDULES_DIR, `${clientConfig.id}-${monthLabel}.json`);
  if (!fs.existsSync(dataPath)) return { pass: true, severity: 'info', issue: 'no-data-schedule' };
  if (!fs.existsSync(committedPath)) return { pass: true };
  const dataStat = fs.statSync(dataPath);
  const committedStat = fs.statSync(committedPath);
  if (dataStat.mtimeMs >= committedStat.mtimeMs) return { pass: true };
  return {
    pass: false,
    severity: 'medium',
    issue: 'data/ schedule is older than committed seed ; may indicate redeploy reset or read-path bug',
    details: [
      `data/ mtime: ${new Date(dataStat.mtimeMs).toISOString()}`,
      `schedules/ mtime: ${new Date(committedStat.mtimeMs).toISOString()}`,
    ],
    remediation: 'Run 10b-publish-scheduled to refresh data/ from actual state.',
  };
}

const ALL_CHECKS = [
  { id: 'scheduled-posts-reality',  fn: scheduledPostsReality,  scope: 'per-client' },
  { id: 'published-posts-live',     fn: publishedPostsLive,     scope: 'per-client' },
  { id: 'published-posts-in-listing', fn: publishedPostsInListing, scope: 'per-client' },
  { id: 'sitemap-no-redirects',    fn: sitemapNoRedirects,    scope: 'per-client' },
  { id: 'summary-not-truncated',   fn: summaryNotTruncated,   scope: 'per-client' },
  { id: 'meta-desc-in-range',      fn: metaDescInRange,       scope: 'per-client' },
  { id: 'cron-ran-recently',       fn: cronRanRecently,       scope: 'per-client' },
  { id: 'env-vars-present',        fn: envVarsPresent,        scope: 'global' },
  { id: 'data-schedule-fresher',   fn: dataScheduleFresher,   scope: 'per-client' },
];

// --------------------------------------------------------------------------
// Runner
// --------------------------------------------------------------------------

/**
 * Run all checks and return a structured audit report.
 *
 * @param {Array<object>} clients - from config/clients.js
 * @param {string} monthLabel
 * @returns {object} audit report
 */
export async function runSystemAudit(clients, monthLabel) {
  // Manual-mode clients aren't on the cron; their state is whatever the
  // operator last pushed by running run-manual-client.js. Auditing them
  // here would produce false-positive "cron stale" alerts every day.
  const active = clients.filter((c) => c.active !== false && c.mode !== 'manual');
  const report = {
    generatedAt: new Date().toISOString(),
    monthLabel,
    globalChecks: [],
    perClient: {},
    summary: { totalFailures: 0, critical: 0, high: 0, medium: 0 },
  };

  // Global checks
  for (const check of ALL_CHECKS.filter((c) => c.scope === 'global')) {
    try {
      const result = await check.fn({});
      report.globalChecks.push({ id: check.id, ...result });
      if (!result.pass) {
        report.summary.totalFailures += 1;
        if (result.severity) report.summary[result.severity] = (report.summary[result.severity] || 0) + 1;
      }
    } catch (err) {
      report.globalChecks.push({ id: check.id, pass: false, severity: 'high', issue: `check crashed: ${err.message}` });
      report.summary.totalFailures += 1;
      report.summary.high += 1;
    }
  }

  // Per-client checks
  for (const client of active) {
    report.perClient[client.id] = [];
    for (const check of ALL_CHECKS.filter((c) => c.scope === 'per-client')) {
      try {
        const result = await check.fn({ clientConfig: client, monthLabel });
        report.perClient[client.id].push({ id: check.id, ...result });
        if (!result.pass) {
          report.summary.totalFailures += 1;
          if (result.severity) report.summary[result.severity] = (report.summary[result.severity] || 0) + 1;
        }
      } catch (err) {
        report.perClient[client.id].push({ id: check.id, pass: false, severity: 'high', issue: `check crashed: ${err.message}` });
        report.summary.totalFailures += 1;
        report.summary.high += 1;
      }
    }
  }

  return report;
}

/**
 * Save audit report to data/_audit.json so the dashboard can read it.
 */
export function saveAuditReport(report) {
  const outPath = path.join(DATA_DIR, '_audit.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  return outPath;
}

/**
 * Format the audit report as a plain-text summary for stdout or email.
 */
export function formatAuditSummary(report) {
  const lines = [
    `System Audit ; ${report.generatedAt}`,
    `Month: ${report.monthLabel}`,
    `Failures: ${report.summary.totalFailures} (critical: ${report.summary.critical || 0}, high: ${report.summary.high || 0}, medium: ${report.summary.medium || 0})`,
    '',
  ];
  const pushCheck = (prefix, c) => {
    if (c.pass) return;
    lines.push(`  ${prefix} [${c.severity || '?'}] ${c.id}: ${c.issue}`);
    for (const d of c.details?.slice(0, 3) || []) lines.push(`      - ${d}`);
    if (c.remediation) lines.push(`      → ${c.remediation}`);
  };
  if (report.globalChecks.some((c) => !c.pass)) {
    lines.push('Global:');
    for (const c of report.globalChecks) pushCheck('-', c);
  }
  for (const [clientId, checks] of Object.entries(report.perClient)) {
    if (checks.every((c) => c.pass)) continue;
    lines.push(`${clientId}:`);
    for (const c of checks) pushCheck('-', c);
  }
  if (report.summary.totalFailures === 0) lines.push('All checks passed ✓');
  return lines.join('\n');
}
