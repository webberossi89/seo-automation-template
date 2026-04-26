/**
 * bot/commands/audit.js
 * /audit <client> ; Show latest technical crawl results.
 */

import { SlashCommandBuilder } from 'discord.js';
import { findClient, getClientSnapshot, getLatestMonth, getClientChoices } from '../lib/data.js';
import { auditEmbed } from '../lib/embeds.js';

export const data = new SlashCommandBuilder()
  .setName('audit')
  .setDescription('Show technical audit for a client')
  .addStringOption((opt) =>
    opt.setName('client').setDescription('Client ID or name').setRequired(true).setAutocomplete(true),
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

  const month = getLatestMonth(client.id);
  const snapshot = month ? getClientSnapshot(client.id, month) : null;
  await interaction.reply({ embeds: [auditEmbed(client, snapshot?.crawl)] });
}
