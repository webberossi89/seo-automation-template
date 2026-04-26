/**
 * scripts/04-analyze.js
 * Load saved data files and run Claude AI analysis for all active clients.
 * Saves to data/{id}/{month}/analysis.json.
 *
 * Usage: node scripts/04-analyze.js [YYYY-MM]
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { analyzeAll } from '../lib/analysis.js';
import { getPriorMonthTasks } from '../lib/tasks.js';
import { getCurrentMonthLabel } from '../lib/utils.js';
import { formatUsage, getUsage } from '../lib/claude.js';
import { clients } from '../config/clients.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const monthLabel = process.argv[2] || getCurrentMonthLabel();

function loadJSON(fp) {
  if (!fs.existsSync(fp)) return null;
  return JSON.parse(fs.readFileSync(fp, 'utf8'));
}

async function run() {
  console.log(`\nRunning AI analysis ; ${monthLabel}\n`);

  const active = clients.filter((c) => c.active !== false && c.mode !== 'manual' && (!process.env.CLIENT_ID || c.id === process.env.CLIENT_ID));

  for (const client of active) {
    try {
      console.log(`  ${client.name}...`);
      const dataDir = path.join(__dirname, `../data/${client.id}/${monthLabel}`);

      const gscData = loadJSON(path.join(dataDir, 'gsc.json'));
      const ahrefsData = loadJSON(path.join(dataDir, 'ahrefs.json'));
      const crawlData = loadJSON(path.join(dataDir, 'crawl.json'));
      const contentData = loadJSON(path.join(dataDir, 'content.json'));
      const backlinkIntel = loadJSON(path.join(dataDir, 'backlinks.json'));
      const serpFeaturesData = loadJSON(path.join(dataDir, 'serp-features.json'));
      const serpIntel = loadJSON(path.join(dataDir, 'serp-intel.json'));

      if (!gscData || !ahrefsData || !crawlData) {
        console.warn(`    ⚠ Missing data files ; run scripts 01-03 first`);
        continue;
      }

      if (!contentData) console.warn(`    ⚠ No content.json ; run 03b-fetch-content.js for richer analysis`);
      if (!backlinkIntel) console.warn(`    ⚠ No backlinks.json ; link-building tasks will be skipped`);
      if (!serpIntel && client.moneyKeywords?.length) console.warn(`    ⚠ No serp-intel.json ; run 02c-money-keyword-serp.js to add SERP-driven tasks`);

      const priorTasks = getPriorMonthTasks(client.id, monthLabel);
      const analysis = await analyzeAll(client, gscData, ahrefsData, crawlData, priorTasks, contentData, backlinkIntel, serpFeaturesData, serpIntel);

      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(path.join(dataDir, 'analysis.json'), JSON.stringify(analysis, null, 2));
      console.log(`    ✓ Analysis saved (${analysis.taskList.length} tasks generated)`);
    } catch (err) {
      console.error(`    ✗ ${err.message}`);
    }
  }

  console.log('\n' + formatUsage(getUsage()));
  console.log('\nDone.');
}

run();
