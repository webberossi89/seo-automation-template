/**
 * scripts/05-build-tasks.js
 * Save this month's AI-generated task list to data/{id}/tasks.json.
 * Tasks default to 'not-started' ; the operator updates statuses before next month's pipeline.
 *
 * Usage: node scripts/05-build-tasks.js [YYYY-MM]
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { saveMonthTasks } from '../lib/tasks.js';
import { getCurrentMonthLabel } from '../lib/utils.js';
import { clients } from '../config/clients.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const monthLabel = process.argv[2] || getCurrentMonthLabel();

async function run() {
  console.log(`\nSaving task lists ; ${monthLabel}\n`);

  const active = clients.filter((c) => c.active !== false && c.mode !== 'manual' && (!process.env.CLIENT_ID || c.id === process.env.CLIENT_ID));

  for (const client of active) {
    try {
      const analysisPath = path.join(
        __dirname, `../data/${client.id}/${monthLabel}/analysis.json`
      );

      if (!fs.existsSync(analysisPath)) {
        console.warn(`  ⚠ ${client.name}: no analysis.json ; run script 04 first`);
        continue;
      }

      const analysis = JSON.parse(fs.readFileSync(analysisPath, 'utf8'));

      if (!analysis.taskList?.length) {
        console.warn(`  ⚠ ${client.name}: task list is empty`);
        continue;
      }

      saveMonthTasks(client.id, monthLabel, analysis.taskList);
      console.log(`  ✓ ${client.name} ; ${analysis.taskList.length} tasks saved to data/${client.id}/tasks.json`);
    } catch (err) {
      console.error(`  ✗ ${client.name}: ${err.message}`);
    }
  }

  console.log('\nDone.');
  console.log(`\nReminder: Update task statuses in data/{client-id}/tasks.json before next month's pipeline runs.`);
}

run();
