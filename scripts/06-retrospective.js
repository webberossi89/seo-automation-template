/**
 * scripts/06-retrospective.js
 * Read and display last month's task completion status for all active clients.
 * This is a diagnostic/review script ; it shows what was accomplished before
 * the pipeline generates the retrospective narrative via Claude.
 *
 * Usage: node scripts/06-retrospective.js [YYYY-MM]
 * (YYYY-MM = current month; reads prior month's tasks)
 */

import 'dotenv/config';
import { getPriorMonthTasks, scoreRetrospective } from '../lib/tasks.js';
import { getCurrentMonthLabel } from '../lib/utils.js';
import { clients } from '../config/clients.js';

const monthLabel = process.argv[2] || getCurrentMonthLabel();

const STATUS_ICONS = {
  completed: '✓',
  'in-progress': '◑',
  'not-started': '○',
};

async function run() {
  console.log(`\nRetrospective Review ; prior month tasks (for ${monthLabel} report)\n`);

  const active = clients.filter((c) => c.active !== false && c.mode !== 'manual' && (!process.env.CLIENT_ID || c.id === process.env.CLIENT_ID));

  for (const client of active) {
    const prior = getPriorMonthTasks(client.id, monthLabel);

    console.log(`\n${client.name} ; ${prior.monthLabel}`);
    console.log('─'.repeat(50));

    if (!prior.tasks.length) {
      console.log('  No committed tasks found for prior month.');
      console.log(`  (First report, or tasks.json not yet populated for ${prior.monthLabel})`);
      continue;
    }

    const score = scoreRetrospective(prior.tasks);
    prior.tasks.forEach((t) => {
      const icon = STATUS_ICONS[t.status] || '?';
      console.log(`  [${icon}] [${t.priority?.toUpperCase() || 'MED'}] ${t.task}`);
    });

    console.log(`\n  Completion: ${score.completed}/${score.total} (${score.completionRate}%)`);
    console.log(`  Completed: ${score.completed} | In Progress: ${score.inProgress} | Not Started: ${score.notStarted}`);
  }

  console.log('\n─'.repeat(50));
  console.log('\nTo update task statuses before the report runs:');
  console.log('  Edit data/{client-id}/tasks.json');
  console.log('  Set each task status to: "completed" | "in-progress" | "not-started"');
}

run();
