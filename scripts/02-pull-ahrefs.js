/**
 * scripts/02-pull-ahrefs.js
 * Pull Ahrefs data (keywords, competitors, backlinks) for all active clients.
 * Saves to data/{id}/{month}/ahrefs.json.
 *
 * Usage: node scripts/02-pull-ahrefs.js [YYYY-MM]
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { pullAhrefsData } from '../lib/ahrefs.js';
import { pullBacklinkIntel } from '../lib/backlinks.js';
import { trackSerpFeatures } from '../lib/serp-features.js';
import { getCurrentMonthLabel } from '../lib/utils.js';
import { clients } from '../config/clients.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const monthLabel = process.argv[2] || getCurrentMonthLabel();

function loadJSON(fp) {
  try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return null; }
}

function priorMonthLabel(label) {
  const [y, m] = label.split('-').map(Number);
  const d = new Date(y, m - 2, 1);
  return d.toISOString().slice(0, 7);
}

async function run() {
  console.log(`\nPulling Ahrefs data ; ${monthLabel}\n`);

  const active = clients.filter((c) => c.active !== false && c.mode !== 'manual' && (!process.env.CLIENT_ID || c.id === process.env.CLIENT_ID));

  for (const client of active) {
    const outDir = path.join(__dirname, `../data/${client.id}/${monthLabel}`);
    fs.mkdirSync(outDir, { recursive: true });

    // ── Primary Ahrefs data (keywords, DR, top pages) ────────────────────────
    try {
      process.stdout.write(`  ${client.name} (${client.domain})... `);
      const data = await pullAhrefsData(client);
      fs.writeFileSync(path.join(outDir, 'ahrefs.json'), JSON.stringify(data, null, 2));
      console.log(`✓  (DR ${data.domainRating ?? 'N/A'}, ${data.keywordGaps.length} gaps)`);
    } catch (err) {
      console.log(`✗`);
      console.error(`    ${err.message}`);
    }

    // ── Backlink intelligence (separate call tree; failure doesn't block) ───
    // Seeds per-prospect target-page recommendations by loading our top pages
    // from the GSC pull that already ran in script 01. Falls back gracefully
    // if GSC data isn't available yet.
    try {
      process.stdout.write(`    backlinks... `);
      const priorPath = path.join(__dirname, `../data/${client.id}/${priorMonthLabel(monthLabel)}/backlinks.json`);
      const priorData = loadJSON(priorPath);
      const gscData = loadJSON(path.join(outDir, 'gsc.json'));
      const ourPages = (gscData?.current?.topPages || [])
        .map((p) => {
          const url = p.keys?.[0];
          if (!url) return null;
          let pagePath;
          try { pagePath = new URL(url).pathname; } catch { pagePath = url; }
          return { url, path: pagePath, title: '' };
        })
        .filter(Boolean);
      const intel = await pullBacklinkIntel(client, priorData, { ourPages });
      fs.writeFileSync(path.join(outDir, 'backlinks.json'), JSON.stringify(intel, null, 2));
      console.log(`✓  (${intel.ourRefdomainCount} refdomains, ${intel.prospectCount} enriched prospects, ${intel.velocityMoM >= 0 ? '+' : ''}${intel.velocityMoM} MoM)`);
    } catch (err) {
      console.log(`✗`);
      console.error(`    ${err.message}`);
    }

    // ── SERP feature tracking via DataForSEO (~$0.002 per keyword) ───────────
    // Tracks AI Overview presence + who gets cited, featured snippet holders,
    // and top competitor domains across the client's target keywords.
    try {
      process.stdout.write(`    SERP features... `);
      const serpReport = await trackSerpFeatures(client);
      fs.writeFileSync(path.join(outDir, 'serp-features.json'), JSON.stringify(serpReport, null, 2));
      console.log(`✓  (${serpReport.successCount}/${serpReport.keywordCount} queries, AI Overview on ${Math.round(serpReport.aiOverviewPresence * 100)}%, client cited on ${serpReport.aiCitingClient})`);
    } catch (err) {
      console.log(`✗`);
      console.error(`    ${err.message}`);
    }
  }

  console.log('\nDone.');
}

run();
