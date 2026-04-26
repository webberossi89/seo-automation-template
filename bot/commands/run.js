/**
 * bot/commands/run.js
 * /run <client> [step] ; Trigger the SEO pipeline (full or a specific step).
 */

import { SlashCommandBuilder } from 'discord.js';
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { findClient, getClientChoices } from '../lib/data.js';
import { getCurrentMonthLabel } from '../../lib/utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '../..');

const STEPS = {
  'pull-gsc': '01-pull-gsc.js',
  'fetch-gbp': '01b-fetch-gbp.js',
  'pull-ahrefs': '02-pull-ahrefs.js',
  'crawl': '03-crawl-technical.js',
  'fetch-content': '03b-fetch-content.js',
  'analyze': '04-analyze.js',
  'build-tasks': '05-build-tasks.js',
  'retrospective': '06-retrospective.js',
  'generate-report': '07-generate-report.js',
  'review-email': '08-review-email.js',
  'deliver': '09-deliver-report.js',
  'implement': '10-implement.js',
};

const STEP_CHOICES = Object.keys(STEPS).map((k) => ({ name: k, value: k }));

export const data = new SlashCommandBuilder()
  .setName('run')
  .setDescription('Run the SEO pipeline for a client')
  .addStringOption((opt) =>
    opt.setName('client').setDescription('Client ID or name').setRequired(true).setAutocomplete(true),
  )
  .addStringOption((opt) =>
    opt
      .setName('step')
      .setDescription('Specific step (default: full pipeline)')
      .setRequired(false)
      .addChoices(...STEP_CHOICES),
  )
  .addStringOption((opt) =>
    opt.setName('month').setDescription('Month (YYYY-MM, default: current)').setRequired(false),
  );

export async function autocomplete(interaction) {
  const focused = interaction.options.getFocused();
  const choices = await getClientChoices(focused);
  await interaction.respond(choices);
}

export async function execute(interaction) {
  const query = interaction.options.getString('client');
  const client = await findClient(query);
  if (!client) {
    await interaction.reply({ content: `Client not found: \`${query}\``, ephemeral: true });
    return;
  }

  const step = interaction.options.getString('step');
  const month = interaction.options.getString('month') || getCurrentMonthLabel();

  // Determine which script to run
  let script, label;
  if (step) {
    script = `scripts/${STEPS[step]}`;
    label = step;
  } else {
    script = 'scripts/orchestrator.js';
    label = 'full pipeline';
  }

  await interaction.reply(`⏳ Running **${label}** for **${client.name}** (${month})...`);

  // Run the script as a child process with CLIENT_ID set
  const child = spawn('node', [script, month], {
    cwd: ROOT,
    env: { ...process.env, CLIENT_ID: client.id },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d.toString()));
  child.stderr.on('data', (d) => (stderr += d.toString()));

  child.on('close', async (code) => {
    const success = code === 0;
    const output = (stdout + stderr).slice(-1500);
    const status = success ? '✅' : '⚠️';

    try {
      await interaction.editReply(
        `${status} **${label}** for **${client.name}** ${success ? 'completed' : 'finished with errors'}.\n\`\`\`\n${output || 'No output'}\n\`\`\``,
      );
    } catch {
      // Interaction may have expired for long-running pipelines
      const channel = interaction.channel;
      if (channel) {
        await channel.send(
          `${status} **${label}** for **${client.name}** ${success ? 'completed' : 'finished with errors'}.`,
        );
      }
    }
  });
}
