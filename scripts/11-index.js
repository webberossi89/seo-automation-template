/**
 * scripts/11-index.js
 * Submit new and updated URLs to Google Indexing API + IndexNow.
 *
 * Reads implement.json from the current month's data folder to find
 * which URLs were created or updated, then submits them.
 *
 * Can also accept explicit URLs as arguments.
 *
 * Usage:
 *   node scripts/11-index.js                              # all clients, current month
 *   node scripts/11-index.js example-client           # one client
 *   node scripts/11-index.js example-client 2026-03   # specific month
 *   node scripts/11-index.js https://example.com/page     # explicit URL (uses first active client)
 *
 * Setup required per client:
 *   1. Google Indexing API: enable in Google Cloud Console → APIs & Services → Enable APIs
 *      Search for "Web Search Indexing API" and enable it for project your-gcp-project
 *   2. IndexNow: add to client config:
 *        indexNow: { key: 'your-key' }
 *      and place a file at public/[key].txt containing just the key.
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { clients } from '../config/clients.js';
import { getCurrentMonthLabel } from '../lib/utils.js';
import { submitUrls } from '../lib/indexing.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── Arg parsing ───────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const explicitUrls = args.filter((a) => a.startsWith('http'));
const clientIdArg  = args.find((a) => !a.startsWith('http') && !/^\d{4}-\d{2}$/.test(a));
const monthArg     = args.find((a) => /^\d{4}-\d{2}$/.test(a));
const monthLabel   = monthArg || getCurrentMonthLabel();

function loadJSON(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; }
}

/**
 * Collect URLs from implement.json that were successfully created or updated.
 */
function extractUrlsFromImplement(implementData) {
  if (!implementData) return [];
  const urls = new Set();

  // New content
  for (const item of implementData.content || []) {
    if (['draft', 'created', 'published'].includes(item.status) && item.url) {
      urls.add(item.url);
    }
  }

  // Meta updates ; re-submit the page so Google picks up the new title/description
  for (const item of implementData.metaUpdates || []) {
    if (item.status === 'updated' && item.url) {
      urls.add(item.url);
    }
  }

  return [...urls];
}

async function indexForClient(client) {
  let urls;

  if (explicitUrls.length) {
    urls = explicitUrls;
    console.log(`  Explicit URLs: ${urls.length}`);
  } else {
    const dataDir = path.join(__dirname, `../data/${client.id}/${monthLabel}`);
    const implementData = loadJSON(path.join(dataDir, 'implement.json'));

    if (!implementData) {
      console.log(`  No implement.json for ${monthLabel} ; skipping`);
      console.log(`  Run 10-implement.js first, or pass explicit URLs as arguments`);
      return;
    }

    urls = extractUrlsFromImplement(implementData);
    if (!urls.length) {
      console.log(`  No successfully implemented URLs found in implement.json`);
      return;
    }

    console.log(`  Found ${urls.length} URL(s) from implement.json (${monthLabel})`);
  }

  // Print URLs to submit
  urls.forEach((u) => console.log(`    → ${u}`));

  const results = await submitUrls(client, urls);

  // ── Google results ────────────────────────────────────────────────────────
  console.log('\n  Google Indexing API:');
  if (!results.googleResults.length) {
    console.log('    skipped');
  } else if (results.googleResults[0]?.status === 'auth_error') {
    console.log(`    ✗ Auth error: ${results.googleResults[0].error}`);
    console.log(`    → Enable "Web Search Indexing API" in Google Cloud Console`);
    console.log(`      Project: your-gcp-project`);
  } else {
    for (const r of results.googleResults) {
      if (r.status === 'submitted') {
        console.log(`    ✓ ${r.url}`);
      } else if (r.code === 403) {
        console.log(`    ✗ 403 ${r.url} ; API not enabled or service account lacks permission`);
        console.log(`      → Enable "Web Search Indexing API" in Google Cloud Console`);
      } else if (r.code === 429) {
        console.log(`    ✗ 429 ${r.url} ; daily rate limit hit (200 URLs/day)`);
      } else {
        console.log(`    ✗ ${r.url} ; ${r.error || r.status}`);
      }
    }
  }

  // ── IndexNow results ──────────────────────────────────────────────────────
  console.log('\n  IndexNow (Bing/Yandex):');
  const inr = results.indexNowStatus;
  if (!inr || inr.status === 'skipped') {
    console.log(`    skipped ; add indexNow: { key: '...' } to client config`);
  } else if (inr.status === 'submitted') {
    console.log(`    ✓ ${inr.urlCount} URL(s) submitted (HTTP ${inr.statusCode})`);
  } else {
    console.log(`    ✗ ${inr.error || `HTTP ${inr.statusCode}`}`);
  }

  // ── Save index log ────────────────────────────────────────────────────────
  const dataDir = path.join(__dirname, `../data/${client.id}/${monthLabel}`);
  if (fs.existsSync(dataDir)) {
    const logPath = path.join(dataDir, 'index-log.json');
    const existing = loadJSON(logPath) || { submissions: [] };
    existing.submissions.push({
      submittedAt: new Date().toISOString(),
      urls,
      google:    results.googleResults,
      indexNow:  results.indexNowStatus,
    });
    fs.writeFileSync(logPath, JSON.stringify(existing, null, 2));
    console.log(`\n  📄 Log saved: data/${client.id}/${monthLabel}/index-log.json`);
  }
}

async function run() {
  console.log(`\nURL Indexing ; ${monthLabel}\n`);

  const active = clients.filter((c) => {
    if (c.active === false) return false;
    if (clientIdArg && c.id !== clientIdArg) return false;
    return true;
  });

  for (const client of active) {
    console.log(`\n▸ ${client.name} (${client.domain})`);
    try {
      await indexForClient(client);
    } catch (err) {
      console.error(`  ✗ Unexpected error: ${err.message}`);
    }
  }

  console.log('\nDone.\n');
}

run().catch((err) => { console.error(err); process.exit(1); });
