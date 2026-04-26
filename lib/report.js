/**
 * lib/report.js
 * White-label PDF report generator.
 * Renders the Handlebars HTML template with per-client branding and prints to PDF via Puppeteer.
 * Output: data/{client-id}/{month}/report.pdf
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Handlebars from 'handlebars';
import puppeteer from 'puppeteer';
import { formatNumber, formatPct, formatPos, delta, pctChange } from './utils.js';
import { buildGSCTrends, getRankHistory } from './history.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE_PATH = path.join(__dirname, '../templates/report.html');

// ---- Handlebars helpers ----
Handlebars.registerHelper('formatNumber', (n) => formatNumber(n));
Handlebars.registerHelper('formatPct', (n) => formatPct(n));
Handlebars.registerHelper('formatPos', (n) => formatPos(n));
Handlebars.registerHelper('delta', (cur, prior) => delta(cur, prior));
Handlebars.registerHelper('pctChange', (cur, prior) => pctChange(cur, prior));
Handlebars.registerHelper('inc', (i) => i + 1);
Handlebars.registerHelper('lookup', (arr, i) => arr?.[i]);
Handlebars.registerHelper('eq', (a, b) => a === b);
Handlebars.registerHelper('gt', (a, b) => Number(a) > Number(b));
Handlebars.registerHelper('lt', (a, b) => Number(a) < Number(b));
Handlebars.registerHelper('lte', (a, b) => Number(a) <= Number(b));
Handlebars.registerHelper('gte', (a, b) => Number(a) >= Number(b));
Handlebars.registerHelper('or', (a, b) => a || b);
Handlebars.registerHelper('and', (a, b) => a && b);
Handlebars.registerHelper('math', (a, op, b) => {
  if (op === '/') return Number(a) / Number(b);
  if (op === '*') return Number(a) * Number(b);
  if (op === '+') return Number(a) + Number(b);
  if (op === '-') return Number(a) - Number(b);
  return 0;
});
Handlebars.registerHelper('splitParagraphs', (text) =>
  text ? text.split('\n\n').filter(Boolean) : [],
);
Handlebars.registerHelper('statusClass', (status) => {
  if (status === 'completed') return 'status-completed';
  if (status === 'in-progress') return 'status-in-progress';
  return 'status-not-started';
});
Handlebars.registerHelper('statusLabel', (status) => {
  if (status === 'completed') return '✓ Completed';
  if (status === 'in-progress') return '◑ In Progress';
  return '○ Not Started';
});
Handlebars.registerHelper('priorityClass', (p) => `priority-${p || 'medium'}`);
Handlebars.registerHelper('formatMonth', (m) => {
  if (!m) return '';
  try {
    return new Date(`${m}-01`).toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
  } catch { return m; }
});
Handlebars.registerHelper('truncateUrl', (url, maxLen = 55) => {
  if (!url) return '';
  const s = String(url);
  return s.length <= maxLen ? s : s.slice(0, maxLen - 1) + '…';
});
Handlebars.registerHelper('urlPath', (url) => {
  if (!url) return '';
  try {
    const u = new URL(url);
    return u.pathname === '/' ? '/' : u.pathname.replace(/\/$/, '');
  } catch {
    return url.replace(/^https?:\/\/[^/]+/, '') || '/';
  }
});

/**
 * Convert a local image to a base64 data URI for embedding in PDF.
 */
function imageToDataUri(imgPath) {
  if (!imgPath || !fs.existsSync(imgPath)) return null;
  const ext = path.extname(imgPath).slice(1).toLowerCase();
  const mime = ext === 'svg' ? 'image/svg+xml' : `image/${ext}`;
  const data = fs.readFileSync(imgPath).toString('base64');
  return `data:${mime};base64,${data}`;
}

function loadGBPData(clientId, monthLabel) {
  const gbpPath = path.join(__dirname, `../data/${clientId}/${monthLabel}/gbp.json`);
  if (!fs.existsSync(gbpPath)) return null;
  try { return JSON.parse(fs.readFileSync(gbpPath, 'utf8')); } catch { return null; }
}

function loadContentSchedule(clientId, monthLabel) {
  const schedulePath = path.join(__dirname, `../data/${clientId}/${monthLabel}/content-schedule.json`);
  if (!fs.existsSync(schedulePath)) return null;
  try { return JSON.parse(fs.readFileSync(schedulePath, 'utf8')); } catch { return null; }
}

function loadImplementData(clientId, monthLabel) {
  const implPath = path.join(__dirname, `../data/${clientId}/${monthLabel}/implement.json`);
  if (!fs.existsSync(implPath)) return null;
  try { return JSON.parse(fs.readFileSync(implPath, 'utf8')); } catch { return null; }
}

/**
 * Load prior month's published article URLs and match against current GSC data
 * to show how last month's content is performing.
 */
function buildContentPerformance(clientId, monthLabel, gscData) {
  // Find prior month's implement.json
  const [y, m] = monthLabel.split('-').map(Number);
  const priorDate = new Date(y, m - 2, 1);
  const priorMonth = priorDate.toISOString().slice(0, 7);
  const implPath = path.join(__dirname, `../data/${clientId}/${priorMonth}/implement.json`);
  if (!fs.existsSync(implPath)) return [];

  let impl;
  try { impl = JSON.parse(fs.readFileSync(implPath, 'utf8')); } catch { return []; }

  const published = (impl.content || []).filter((c) => c.url && (c.status === 'created' || c.status === 'scheduled'));
  if (!published.length) return [];

  // Match against GSC top pages
  const gscPages = gscData?.current?.topPages || [];
  const gscMap = new Map(gscPages.map((p) => [p.keys?.[0], p]));

  return published.map((article) => {
    const gsc = gscMap.get(article.url);
    return {
      title: article.h1 || article.seoTitle || article.title,
      url: article.url,
      clicks: gsc?.clicks ?? 0,
      impressions: gsc?.impressions ?? 0,
      position: gsc?.position ? gsc.position.toFixed(1) : ';',
      ctr: gsc?.ctr ? (gsc.ctr * 100).toFixed(1) + '%' : ';',
      hasData: !!gsc,
    };
  }).sort((a, b) => b.clicks - a.clicks);
}

/**
 * Build and save the PDF report for a client.
 *
 * @param {object} clientConfig
 * @param {object} gscData - from pullGSCData()
 * @param {object} ahrefsData - from pullAhrefsData()
 * @param {object} crawlData - from runTechnicalCrawl()
 * @param {object} analysis - from analyzeAll()
 * @param {object} priorTasks - { monthLabel, tasks, score }
 * @param {string} monthLabel - YYYY-MM
 * @returns {string} Absolute path to the generated PDF
 */
export async function buildReport(
  clientConfig,
  gscData,
  ahrefsData,
  crawlData,
  analysis,
  priorTasks,
  monthLabel,
) {
  const outputDir = path.join(__dirname, `../data/${clientConfig.id}/${monthLabel}`);
  fs.mkdirSync(outputDir, { recursive: true });
  const outputPath = path.join(outputDir, 'report.pdf');

  const monthFormatted = new Date(`${monthLabel}-01`).toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
  });
  const [y, m] = monthLabel.split('-').map(Number);
  const priorDate = new Date(y, m - 2, 1);
  const reportingPeriodFormatted = priorDate.toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
  });
  const generatedAt = new Date().toLocaleDateString('en-US', { dateStyle: 'long' });

  const cur = gscData.current.summary;
  const prev = gscData.previous.summary;

  const templateData = {
    client: clientConfig,
    logoDataUri: imageToDataUri(clientConfig.branding?.logo),
    primaryColor: clientConfig.branding?.primaryColor || '#000000',
    accentColor: clientConfig.branding?.accentColor || '#333333',
    monthLabel,
    monthFormatted,
    reportingPeriodFormatted,
    generatedAt,

    // Retrospective
    hasRetrospective: (priorTasks?.tasks?.length || 0) > 0,
    priorMonthLabel: priorTasks?.monthLabel,
    priorMonthFormatted: priorTasks?.monthLabel
      ? new Date(`${priorTasks.monthLabel}-01`).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
      : null,
    priorTasks: priorTasks?.tasks || [],
    retroScore: priorTasks?.score || null,
    retrospectiveNarrative: analysis.retrospectiveNarrative,

    // Forward plan
    executiveSummary: analysis.executiveSummary,
    taskList: analysis.taskList,
    contentCalendar: (() => {
      const schedule = loadContentSchedule(clientConfig.id, monthLabel);
      if (!schedule?.posts?.length || !analysis.contentCalendar) return analysis.contentCalendar;
      // Build a lookup by slug-ish title match
      const byTitle = new Map(schedule.posts.map((p) => [p.title, p]));
      return analysis.contentCalendar.map((item) => {
        const match = byTitle.get(item.title);
        if (!match) return item;
        const d = new Date(match.publishDate + 'T00:00:00');
        return {
          ...item,
          publishDate: match.publishDate,
          publishDateFormatted: d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
          publishStatus: match.status,
        };
      });
    })(),
    contentCalendarArticles: clientConfig.contentCalendarArticles || analysis.contentCalendar?.length || 8,

    // AI Visibility
    schemaAudit: crawlData.schemaAudit || null,
    aiVisibilityNarrative: analysis.aiVisibilityNarrative || null,

    // GSC
    gsc: {
      current: gscData.current,
      previous: gscData.previous,
      quickWins: gscData.quickWins.slice(0, 8),
      ranges: gscData.ranges,
      clicksDelta: delta(cur.clicks, prev.clicks),
      clicksPct: pctChange(cur.clicks, prev.clicks),
      impressionsDelta: delta(cur.impressions, prev.impressions),
      impressionsPct: pctChange(cur.impressions, prev.impressions),
      // Position: lower = better, so delta is inverted in display
      positionDelta: delta(prev.position, cur.position), // intentionally swapped
      ctrPct: pctChange(cur.ctr, prev.ctr),
    },

    // New section narratives
    performanceHighlights: analysis.performanceHighlights,
    coverageGapNarrative: analysis.coverageGapNarrative,
    competitorNarrative: analysis.competitorNarrative,
    backlinkNarrative: analysis.backlinkNarrative,

    // Where We're Winning ; top 5 keywords and pages by clicks
    winningKeywords: (gscData.current.topQueries || [])
      .slice()
      .sort((a, b) => (b.clicks || 0) - (a.clicks || 0))
      .slice(0, 5),
    winningPages: (gscData.current.topPages || [])
      .slice()
      .sort((a, b) => (b.clicks || 0) - (a.clicks || 0))
      .slice(0, 5),

    // Coverage Gaps ; target keywords not ranking or ranking >50
    coverageGaps: (() => {
      const targetKws = (clientConfig.targetKeywords || []).map((k) => k.toLowerCase());
      const gscMap = new Map(
        (gscData.current.topQueries || []).map((q) => [(q.keys?.[0] || '').toLowerCase(), q]),
      );
      return targetKws.map((kw) => {
        const match = gscMap.get(kw);
        return {
          keyword: kw,
          position: match?.position ?? null,
          impressions: match?.impressions ?? 0,
          status: !match ? 'Not ranking' : match.position > 50 ? 'Ranking >50' : 'Ranking',
        };
      }).filter((g) => g.status !== 'Ranking');
    })(),

    // Competitor table and DRs
    competitorTable: ahrefsData.competitorComparison || [],
    competitorDRs: ahrefsData.competitorDRs || [],

    // Ahrefs
    ahrefs: ahrefsData,

    // Crawl
    crawl: crawlData,

    // Trends
    gscTrends:   buildGSCTrends(clientConfig.id),
    rankHistory: getRankHistory(clientConfig.id, clientConfig.targetKeywords || []),

    // Google Business Profile
    gbp: loadGBPData(clientConfig.id, monthLabel),

    // Content performance ; how last month's articles are doing
    contentPerformance: buildContentPerformance(clientConfig.id, monthLabel, gscData),

    // Next steps
    manualTasks: (analysis.taskList || []).filter((t) => !t.implementable),
    nextReportDate: (() => {
      const [y, m] = monthLabel.split('-').map(Number);
      const next = new Date(y, m, 1); // 1st of next month
      return next.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
    })(),

    // What was implemented this month
    implementation: (() => {
      const impl = loadImplementData(clientConfig.id, monthLabel);
      if (!impl) return null;
      const articles = (impl.content || []).filter((c) => c.status === 'created' || c.status === 'scheduled');
      const refreshes = (impl.refreshes || []).filter((r) => r.status === 'refreshed');
      const metaUpdates = (impl.metaUpdates || []).filter((m) => m.status === 'updated');
      const schemas = (impl.schemaInjections || []).filter((s) => s.status === 'injected' || s.status === 'snippet_provided');
      const hasWork = articles.length + refreshes.length + metaUpdates.length + schemas.length > 0;
      if (!hasWork) return null;
      return { articles, refreshes, metaUpdates, schemas };
    })(),
  };

  const templateSource = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const template = Handlebars.compile(templateSource);
  const html = template(templateData);

  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
  const page = await browser.newPage();
  await page.setContent(html, { waitUntil: 'networkidle0' });
  await page.pdf({
    path: outputPath,
    format: 'Letter',
    printBackground: true,
    margin: { top: '0', right: '0', bottom: '0', left: '0' },
  });
  await browser.close();

  return outputPath;
}
