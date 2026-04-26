/**
 * scripts/run-manual-client.js
 * Fire the audit pipeline for a single manual-mode client on demand.
 *
 * Unlike the monthly orchestrator, this script:
 *   - runs for ONE client at a time (from arg)
 *   - uses pasted Ahrefs/Semrush data instead of paid API calls
 *   - skips auto-implementation (no PRs, no scheduled publishing)
 *   - outputs a markdown todo document to hand to Claude Code
 *
 * Free sources still run automatically where possible:
 *   - GSC (we have the service account)
 *   - Sitemap walk / technical audit
 *   - Schema audit
 *   - Internal-linking graph
 *   - Core Web Vitals (if PSI_API_KEY set)
 *   - E-E-A-T audit
 *   - llms.txt audit
 *   - Structured-answer audit
 *
 * Paid sources require manual data:
 *   - Ahrefs keywords / DR / backlinks ; drop JSON in _manual-input/
 *   - DataForSEO crawl ; skipped for manual clients (too expensive)
 *   - DataForSEO SERP features ; skipped
 *
 * Usage:
 *   node scripts/run-manual-client.js <client-id> [YYYY-MM]
 *   node scripts/run-manual-client.js <client-id> --help-schema
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { clients } from '../config/clients.js';
import { getCurrentMonthLabel, getReportingRanges } from '../lib/utils.js';
import { pullGSCData } from '../lib/gsc.js';
import { runSchemaAudit } from '../lib/schema.js';
import { runTechnicalAudit } from '../lib/technical-audit.js';
import { analyzeInternalLinks } from '../lib/internal-linking.js';
import { auditPageSpeed } from '../lib/page-speed.js';
import { runEEATAudit } from '../lib/eeat-audit.js';
import { auditLlmsTxt } from '../lib/llms-txt.js';
import { auditStructuredAnswers } from '../lib/structured-answers.js';
import { analyzeAll } from '../lib/analysis.js';
import { runSerpIntel } from '../lib/serp-intel.js';
import { getPriorMonthTasks, saveMonthTasks } from '../lib/tasks.js';
import { loadManualSeoData, manualInputStatus, getManualInputSchemaDoc } from '../lib/manual-data-import.js';
import { generateTodoDocument } from '../lib/todo-generator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const args = process.argv.slice(2);

if (args.includes('--help-schema')) {
  console.log(getManualInputSchemaDoc());
  process.exit(0);
}

const clientId = args.find((a) => !a.startsWith('--') && !/^\d{4}-\d{2}$/.test(a));
const monthLabel = args.find((a) => /^\d{4}-\d{2}$/.test(a)) || getCurrentMonthLabel();

if (!clientId) {
  console.error('Usage: node scripts/run-manual-client.js <client-id> [YYYY-MM]');
  console.error('       node scripts/run-manual-client.js --help-schema');
  process.exit(1);
}

const client = clients.find((c) => c.id === clientId);
if (!client) {
  console.error(`No client with id "${clientId}" in config/clients.js`);
  process.exit(1);
}
if (client.mode !== 'manual') {
  console.error(`Client "${clientId}" is not in manual mode (set mode: 'manual' in config/clients.js or use the normal orchestrator).`);
  process.exit(1);
}

const dataDir = path.join(__dirname, `../data/${clientId}/${monthLabel}`);
fs.mkdirSync(dataDir, { recursive: true });

function saveJSON(name, data) {
  fs.writeFileSync(path.join(dataDir, name), JSON.stringify(data, null, 2));
}
function loadJSON(fp) { try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return null; } }

function banner(text) {
  const line = '═'.repeat(text.length + 4);
  console.log(`\n╔${line}╗\n║  ${text}  ║\n╚${line}╝\n`);
}

/**
 * Build a minimal GSC-shaped object so analyzeAll can render without
 * crashing when the service account has no property access.
 */
function emptyGscShape(monthLabel) {
  const ranges = getReportingRanges(monthLabel);
  const empty = { clicks: 0, impressions: 0, ctr: 0, position: 0 };
  return {
    current:  { summary: empty, topQueries: [], topPages: [], pageQueryPairs: [] },
    previous: { summary: empty, topQueries: [], topPages: [] },
    quickWins: [],
    ranges,
    _noGscAccess: true,
  };
}

async function run() {
  banner(`Manual Scan ; ${client.name} ; ${monthLabel}`);

  // ── 0. Check for manual input ──────────────────────────────────────────
  const manualStatus = manualInputStatus(clientId, monthLabel);
  console.log(`Manual input dir: ${manualStatus.dir}`);
  console.log(`  ahrefs.json:  ${manualStatus.files.ahrefsJson ? '✓' : '✗'}`);
  console.log(`  semrush.csv:  ${manualStatus.files.semrushCsv ? '✓' : '✗'}`);
  console.log(`  overview.json: ${manualStatus.files.overview ? '✓' : '✗'}`);
  console.log('');

  const manualSeoData = loadManualSeoData(clientId, monthLabel);
  if (!manualSeoData) {
    console.log('⚠ No Ahrefs/Semrush data loaded. The pipeline will run with GSC + free audits only.');
    console.log('  To provide keyword data, run with --help-schema for the expected file formats.\n');
  } else {
    console.log(`✓ Loaded manual SEO data (source: ${manualSeoData.source})`);
    console.log(`  DR: ${manualSeoData.domainRating ?? 'n/a'} | Refdomains: ${manualSeoData.referringDomains ?? 'n/a'} | Keywords: ${manualSeoData.organicKeywords.length} | Top pages: ${manualSeoData.topPages.length}\n`);
  }

  // ── 1. GSC (free, auto if the service account has access) ──────────────
  let gscData = null;
  try {
    console.log('[1/6] Pulling GSC data...');
    const ranges = getReportingRanges(monthLabel);
    gscData = await pullGSCData(client, ranges);
    saveJSON('gsc.json', gscData);
    console.log(`  ✓ ${gscData.current.summary.clicks} clicks, ${gscData.current.summary.impressions} impressions`);
  } catch (err) {
    console.warn(`  ⚠ GSC pull failed: ${err.message}`);
    console.warn(`    Continuing without GSC data (common for manual clients ; their service account often lacks property access).`);
  }

  // ── 2. Save (or derive) the ahrefs-shaped data ──────────────────────────
  const ahrefsData = manualSeoData || {
    domainRating: null,
    referringDomains: null,
    organicKeywords: [],
    topPages: [],
    keywordGaps: [],
    competitorDRs: [],
    competitorComparison: [],
    _manual: true,
    _noData: true,
  };
  saveJSON('ahrefs.json', ahrefsData);

  // ── 3. Technical audits (sitemap walk, schema, linking, CWV, EEAT, llms, answers) ───
  console.log('[2/6] Running technical audits (sitemap + schema + linking + CWV + E-E-A-T + llms.txt)...');
  const baseUrl = `https://www.${client.domain.replace(/^www\./, '')}`;
  let technicalAudit = null, schemaAudit = null, internalLinking = null;
  let pageSpeed = null, eeat = null, llmsTxt = null, structuredAnswers = null;

  try { technicalAudit = await runTechnicalAudit(client); } catch (err) { console.warn(`  ⚠ technical audit: ${err.message}`); }
  try { schemaAudit = await runSchemaAudit(client); } catch (err) { console.warn(`  ⚠ schema audit: ${err.message}`); }

  if (technicalAudit?.pageAudits) {
    try { internalLinking = analyzeInternalLinks(technicalAudit.pageAudits, baseUrl); } catch (err) { console.warn(`  ⚠ internal linking: ${err.message}`); }
    try {
      const targetUrls = [baseUrl, ...technicalAudit.pageAudits.slice(1, 6).map((p) => p.finalUrl || p.url)];
      pageSpeed = await auditPageSpeed(targetUrls);
    } catch (err) { console.warn(`  ⚠ CWV: ${err.message}`); }
    try {
      const sitemapUrls = technicalAudit.pageAudits.map((p) => p.finalUrl || p.url);
      eeat = await runEEATAudit(client, { sitemapUrls });
    } catch (err) { console.warn(`  ⚠ E-E-A-T: ${err.message}`); }
    try {
      const blogDir = client.nextjs?.blogDir || 'blog';
      const contentUrls = technicalAudit.pageAudits
        .map((p) => p.finalUrl || p.url)
        .filter((u) => u && u.includes(`/${blogDir}/`));
      structuredAnswers = await auditStructuredAnswers(contentUrls);
    } catch (err) { console.warn(`  ⚠ structured answers: ${err.message}`); }
  }
  try { llmsTxt = await auditLlmsTxt(client); } catch (err) { console.warn(`  ⚠ llms.txt: ${err.message}`); }

  // Save crawl.json (skipping the pageAudits blob like the regular pipeline does)
  const techForDisk = technicalAudit ? { ...technicalAudit, pageAudits: undefined } : null;
  saveJSON('crawl.json', {
    crawlSummary: { crawledPages: 0, totalPages: 0, brokenCount: 0, missingMetaCount: 0, redirectChainCount: 0, thinContentCount: 0 },
    brokenLinks: [], missingMeta: [], redirectChains: [], thinContent: [],
    schemaAudit,
    technicalAudit: techForDisk,
    internalLinking,
    pageSpeed,
    eeat,
    llmsTxt,
    structuredAnswers,
  });

  // ── 4. Money-keyword SERP intel (opt-in via client.moneyKeywords) ──────
  let serpIntel = null;
  if (client.moneyKeywords?.length) {
    console.log(`[3/6] Money-keyword SERP intel (${client.moneyKeywords.length} keywords)...`);
    try {
      // Pass the full sitemap from the technical audit so inventoryClientPages
      // can detect existing location/service-city pages and avoid flagging
      // gaps for pages the client already has.
      const inventoryUrls = (technicalAudit?.pageAudits || []).map((p) => p.finalUrl || p.url).filter(Boolean);
      serpIntel = await runSerpIntel(client, { monthLabel, inventoryUrls });
      saveJSON('serp-intel.json', serpIntel);
      console.log(`  ✓ ${serpIntel.actionableGapCount} actionable gap(s) flagged (inventory: ${inventoryUrls.length} URLs)`);
    } catch (err) {
      console.warn(`  ⚠ SERP intel failed: ${err.message}`);
    }
  } else {
    console.log('[3/6] Money-keyword SERP intel: skipped (no moneyKeywords configured)');
  }

  // ── 5. Analysis (Claude) ────────────────────────────────────────────────
  console.log('[4/6] Running Claude analysis...');
  // GSC is ideal but not strictly required for manual clients ; many won't
  // have the service account added as a property user. Fall back to an
  // empty GSC shape so analyzeAll's prompt blocks render with sensible
  // defaults ("no GSC data available this run") instead of crashing.
  const gscForAnalysis = gscData || emptyGscShape(monthLabel);
  const crawlData = loadJSON(path.join(dataDir, 'crawl.json'));
  const priorTasks = getPriorMonthTasks(clientId, monthLabel);
  const analysis = await analyzeAll(client, gscForAnalysis, ahrefsData, crawlData, priorTasks, null, null, null, serpIntel);
  saveJSON('analysis.json', analysis);
  console.log(`  ✓ ${analysis.taskList?.length || 0} tasks generated`);

  // ── 6. Save tasks + generate todo doc ───────────────────────────────────
  console.log('[5/6] Committing tasks to tasks.json...');
  if (analysis.taskList?.length) {
    saveMonthTasks(clientId, monthLabel, analysis.taskList);
    console.log(`  ✓ ${analysis.taskList.length} tasks saved`);
  }

  console.log('[6/6] Generating todo document...');
  const todoMd = generateTodoDocument(client, monthLabel, {
    analysis,
    gsc: gscData,
    ahrefs: ahrefsData,
    crawl: crawlData,
    backlinks: null,
    serpFeatures: null,
    serpIntel,
  });
  const todoPath = path.join(dataDir, 'todo.md');
  fs.writeFileSync(todoPath, todoMd);
  console.log(`  ✓ Todo document written to: ${todoPath}`);
  console.log(`  (${todoMd.split('\n').length} lines, ${todoMd.length} bytes)`);

  banner(`Manual scan complete ; ${client.name}`);
  console.log(`Next step: hand the todo doc to Claude Code.`);
  console.log(`  cat "${todoPath}" | pbcopy    # macOS: copy to clipboard`);
  console.log(`  cat "${todoPath}"              # view`);
  console.log('');
}

run().catch((err) => {
  console.error(`\n✗ Manual scan failed: ${err.message}`);
  console.error(err.stack);
  process.exit(1);
});
