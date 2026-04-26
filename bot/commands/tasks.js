/**
 * bot/commands/tasks.js
 * /tasks <client> [month] ; Show task list and completion status.
 */

import { SlashCommandBuilder } from 'discord.js';
import { findClient, getLatestMonth, readTasks, getClientChoices } from '../lib/data.js';
import { tasksEmbed } from '../lib/embeds.js';

export const data = new SlashCommandBuilder()
  .setName('tasks')
  .setDescription('Show SEO tasks for a client')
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

  const month = interaction.options.getString('month') || getLatestMonth(client.id) || new Date().toISOString().slice(0, 7);
  const tasksData = readTasks(client.id);
  await interaction.reply({ embeds: [tasksEmbed(client, tasksData, month)] });
}
