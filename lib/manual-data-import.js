/**
 * lib/manual-data-import.js
 * Manual-mode clients aren't in our Ahrefs / DataForSEO accounts, so we
 * can't auto-pull their data. Instead, the operator exports from Ahrefs
 * or Semrush and drops files at a known path; this module reads + adapts
 * whatever format they provide into the internal schema that the rest of
 * the pipeline expects.
 *
 * Supported drop-zone paths (per client + month):
 *   data/<client>/_manual-input/<month>/ahrefs.json
 *   data/<client>/_manual-input/<month>/semrush.csv
 *   data/<client>/_manual-input/<month>/raw-paste.txt   (Claude parses this)
 *
 * If nothing is present, each adapter returns null and the caller decides
 * whether to proceed without that data source (free sources like GSC still
 * work) or bail.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '../data');

function inputDir(clientId, monthLabel) {
  return path.join(DATA_DIR, clientId, '_manual-input', monthLabel);
}

function loadJson(fp) {
  try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return null; }
}

function loadText(fp) {
  try { return fs.readFileSync(fp, 'utf8'); } catch { return null; }
}

// ── Ahrefs JSON (internal schema, most reliable format) ─────────────────────
// Expected top-level fields (all optional, include what you have):
//   domainRating: number
//   referringDomains: number
//   organicKeywords: Array<{ keyword, volume, position, keyword_difficulty, url }>
//   topPages: Array<{ url, sum_traffic, keywords }>
//   keywordGaps: Array<{ keyword, volume, keyword_difficulty, bestCompetitorDomain }>
//   competitorDRs: Array<{ domain, dr }>
function readAhrefsJson(clientId, monthLabel) {
  return loadJson(path.join(inputDir(clientId, monthLabel), 'ahrefs.json'));
}

// ── Semrush CSV adapter (the "Organic Positions" export) ────────────────────
// Semrush CSV columns: Keyword, Position, Search Volume, Keyword Difficulty,
// CPC, URL, Traffic, Traffic (%), Competition, Number of Results, SERP
// Features by Keyword, Keyword Intents, Position Type, Last Update.
function readSemrushCsv(clientId, monthLabel) {
  const csvPath = path.join(inputDir(clientId, monthLabel), 'semrush.csv');
  const raw = loadText(csvPath);
  if (!raw) return null;

  const lines = raw.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return null;

  // Parse header + rows (simple splitter ; Semrush uses commas, quotes fields
  // that contain commas). Good enough for 95% of rows; broken rows are skipped.
  const header = parseCsvRow(lines[0]).map((h) => h.toLowerCase().trim());
  const idx = (name) => header.indexOf(name);
  const iKw  = idx('keyword');
  const iPos = idx('position');
  const iVol = idx('search volume');
  const iKd  = idx('keyword difficulty');
  const iUrl = idx('url');
  const iTraffic = idx('traffic');

  const organicKeywords = [];
  const urlTraffic = new Map();
  for (let i = 1; i < lines.length; i++) {
    const row = parseCsvRow(lines[i]);
    if (row.length < header.length - 2) continue;
    const kw = (row[iKw] || '').trim();
    if (!kw) continue;
    const entry = {
      keyword: kw,
      position: parseFloat(row[iPos]) || null,
      volume: parseInt(row[iVol], 10) || 0,
      keyword_difficulty: parseInt(row[iKd], 10) || null,
      url: (row[iUrl] || '').trim(),
      traffic: parseFloat(row[iTraffic]) || 0,
    };
    organicKeywords.push(entry);
    if (entry.url) {
      urlTraffic.set(entry.url, (urlTraffic.get(entry.url) || 0) + entry.traffic);
    }
  }

  const topPages = [...urlTraffic.entries()]
    .sort(([, a], [, b]) => b - a)
    .slice(0, 10)
    .map(([url, traffic]) => ({ url, sum_traffic: Math.round(traffic) }));

  return {
    source: 'semrush',
    organicKeywords: organicKeywords.slice(0, 100),
    topPages,
    // Semrush positions export doesn't include Authority Score or referring
    // domains ; operator has to provide those separately via ahrefs.json or
    // the domain-overview fields below.
    domainRating: null,
    referringDomains: null,
  };
}

function parseCsvRow(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { cur += '"'; i++; continue; }
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === ',' && !inQuotes) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

// ── Manual overview (single small JSON for DR, refdomains, etc.) ────────────
// data/<client>/_manual-input/<month>/overview.json:
//   { domainRating, referringDomains, estimatedOrganicTraffic }
function readOverview(clientId, monthLabel) {
  return loadJson(path.join(inputDir(clientId, monthLabel), 'overview.json'));
}

// --------------------------------------------------------------------------
// Main entry ; merge whatever sources are present into an ahrefs-shaped object
// --------------------------------------------------------------------------

/**
 * Load manually-provided SEO data for a client + month. Merges Ahrefs JSON,
 * Semrush CSV, and overview.json if present. Returns null if nothing is
 * present at all; returns a partial object if some sources are present.
 */
export function loadManualSeoData(clientId, monthLabel) {
  const ahrefsJson = readAhrefsJson(clientId, monthLabel);
  const semrush = readSemrushCsv(clientId, monthLabel);
  const overview = readOverview(clientId, monthLabel);

  if (!ahrefsJson && !semrush && !overview) return null;

  // Ahrefs JSON takes precedence where fields overlap; Semrush fills in
  // organic keywords / top pages if Ahrefs JSON didn't carry them.
  const merged = {
    source: ahrefsJson ? (semrush ? 'ahrefs+semrush' : 'ahrefs') : (semrush ? 'semrush' : 'overview'),
    domainRating:      ahrefsJson?.domainRating      ?? overview?.domainRating      ?? null,
    referringDomains:  ahrefsJson?.referringDomains  ?? overview?.referringDomains  ?? null,
    organicTraffic:    ahrefsJson?.organicTraffic    ?? overview?.estimatedOrganicTraffic ?? null,
    organicKeywords:   ahrefsJson?.organicKeywords   ?? semrush?.organicKeywords    ?? [],
    topPages:          ahrefsJson?.topPages          ?? semrush?.topPages           ?? [],
    keywordGaps:       ahrefsJson?.keywordGaps       ?? [],
    competitorDRs:     ahrefsJson?.competitorDRs     ?? [],
    competitorComparison: ahrefsJson?.competitorComparison ?? [],
    _manual: true,
  };

  return merged;
}

/**
 * List which manual inputs are present for a client + month (useful for
 * run-manual-client.js to tell the operator what's loaded vs missing).
 */
export function manualInputStatus(clientId, monthLabel) {
  const base = inputDir(clientId, monthLabel);
  return {
    dir: base,
    exists: fs.existsSync(base),
    files: {
      ahrefsJson: fs.existsSync(path.join(base, 'ahrefs.json')),
      semrushCsv: fs.existsSync(path.join(base, 'semrush.csv')),
      overview: fs.existsSync(path.join(base, 'overview.json')),
      rawPaste: fs.existsSync(path.join(base, 'raw-paste.txt')),
    },
  };
}

/**
 * Print a helpful message showing what schema the operator can drop in.
 */
export function getManualInputSchemaDoc() {
  return `# Manual Input Schema

Drop files at: data/<client-id>/_manual-input/<YYYY-MM>/

## Option A: ahrefs.json (most complete ; preferred)

\`\`\`json
{
  "domainRating": 35,
  "referringDomains": 180,
  "organicKeywords": [
    { "keyword": "example kw", "volume": 1200, "position": 8.2, "keyword_difficulty": 15, "url": "https://site.com/page" }
  ],
  "topPages": [
    { "url": "https://site.com/pillar", "sum_traffic": 5400, "keywords": 80 }
  ],
  "keywordGaps": [
    { "keyword": "competitor kw", "volume": 900, "keyword_difficulty": 20, "bestCompetitorDomain": "competitor.com" }
  ],
  "competitorDRs": [
    { "domain": "competitor.com", "dr": 55 }
  ]
}
\`\`\`

## Option B: semrush.csv (Organic Positions export)

Export from Semrush → Organic Research → Positions → Export to CSV.
No edits needed ; drop the file as-is.

## Option C: overview.json (just the DR + refdomains headline metrics)

\`\`\`json
{ "domainRating": 35, "referringDomains": 180, "estimatedOrganicTraffic": 1200 }
\`\`\`

Mix-and-match: ahrefs.json takes precedence; semrush.csv fills gaps.
`;
}
