/**
 * scripts/07-generate-report.js
 * Build the branded white-label PDF report for all active clients.
 * Output: data/{id}/{month}/report.pdf
 *
 * Usage: node scripts/07-generate-report.js [YYYY-MM]
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { buildReport } from '../lib/report.js';
import { getPriorMonthTasks, scoreRetrospective } from '../lib/tasks.js';
import { getCurrentMonthLabel } from '../lib/utils.js';
import { clients } from '../config/clients.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const monthLabel = process.argv[2] || getCurrentMonthLabel();

function loadJSON(fp) {
  if (!fs.existsSync(fp)) return null;
  return JSON.parse(fs.readFileSync(fp, 'utf8'));
}

async function run() {
  console.log(`\nGenerating PDF reports ; ${monthLabel}\n`);

  const active = clients.filter((c) => c.active !== false && c.mode !== 'manual' && (!process.env.CLIENT_ID || c.id === process.env.CLIENT_ID));

  for (const client of active) {
    try {
      console.log(`  ${client.name}...`);
      const dataDir = path.join(__dirname, `../data/${client.id}/${monthLabel}`);

      const gscData = loadJSON(path.join(dataDir, 'gsc.json'));
      const ahrefsData = loadJSON(path.join(dataDir, 'ahrefs.json'));
      const crawlData = loadJSON(path.join(dataDir, 'crawl.json'));
      const analysis = loadJSON(path.join(dataDir, 'analysis.json'));

      if (!gscData || !ahrefsData || !crawlData || !analysis) {
        console.warn(`    ⚠ Missing data files ; run scripts 01–04 first`);
        continue;
      }

      const priorTasksRaw = getPriorMonthTasks(client.id, monthLabel);
      const priorTasks = {
        ...priorTasksRaw,
        score: scoreRetrospective(priorTasksRaw.tasks),
      };

      const pdfPath = await buildReport(
        client, gscData, ahrefsData, crawlData, analysis, priorTasks, monthLabel
      );

      console.log(`    ✓ PDF → ${pdfPath}`);
    } catch (err) {
      console.error(`    ✗ ${err.message}`);
    }
  }

  console.log('\nDone.');
}

run();
