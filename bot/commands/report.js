/**
 * bot/commands/report.js
 * /report <client> [month] ; Show or attach the latest PDF report.
 */

import { SlashCommandBuilder, AttachmentBuilder } from 'discord.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { findClient, getLatestMonth, getClientSnapshot, getClientChoices } from '../lib/data.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '../../data');

export const data = new SlashCommandBuilder()
  .setName('report')
  .setDescription('Get the latest SEO report for a client')
  .addStringOption((opt) =>
    opt.setName('client').setDescription('Client ID or name').setRequired(true).setAutocomplete(true),
  )
  .addStringOption((opt) =>
    opt.setName('month').setDescription('Month (YYYY-MM, default: latest)').setRequired(false),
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

  const month = interaction.options.getString('month') || getLatestMonth(client.id);
  if (!month) {
    await interaction.reply({ content: `No data available for **${client.name}**. Run the pipeline first.`, ephemeral: true });
    return;
  }

  const pdfPath = path.join(DATA_DIR, client.id, month, 'report.pdf');
  if (fs.existsSync(pdfPath)) {
    const attachment = new AttachmentBuilder(pdfPath, { name: `${client.id}-${month}-report.pdf` });
    await interaction.reply({
      content: `📄 **${client.name}** ; ${month} SEO Report`,
      files: [attachment],
    });
    return;
  }

  // No PDF yet ; show a summary from analysis.json if available
  const snapshot = getClientSnapshot(client.id, month);
  if (snapshot?.analysis?.executiveSummary || snapshot?.analysis?.executive_summary) {
    const summary = snapshot.analysis.executiveSummary || snapshot.analysis.executive_summary;
    const text = typeof summary === 'string' ? summary : JSON.stringify(summary, null, 2);
    await interaction.reply({
      content: `📊 **${client.name}** ; ${month} Analysis Summary\n\n${text.slice(0, 1900)}`,
    });
  } else {
    await interaction.reply({
      content: `No report found for **${client.name}** (${month}). Run \`/run ${client.id}\` to generate one.`,
      ephemeral: true,
    });
  }
}
