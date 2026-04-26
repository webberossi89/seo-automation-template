/**
 * bot/commands/content.js
 * /content <client> [action] ; View scheduled posts or approve them for publishing.
 *
 * Actions:
 *   schedule (default) ; Show the content schedule with statuses
 *   approve <slug|all> ; Move post(s) from pending_review → pending
 */

import { SlashCommandBuilder, EmbedBuilder } from 'discord.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { findClient, getClientChoices } from '../lib/data.js';
import { getCurrentMonthLabel } from '../../lib/utils.js';
import { approveScheduledPost } from '../../scripts/10b-publish-scheduled.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const data = new SlashCommandBuilder()
  .setName('content')
  .setDescription('View or manage scheduled blog content')
  .addStringOption((opt) =>
    opt.setName('client').setDescription('Client ID or name').setRequired(true).setAutocomplete(true),
  )
  .addStringOption((opt) =>
    opt.setName('action').setDescription('Action: schedule or approve').setRequired(false)
      .addChoices(
        { name: 'schedule', value: 'schedule' },
        { name: 'approve', value: 'approve' },
      ),
  )
  .addStringOption((opt) =>
    opt.setName('slug').setDescription('Post slug to approve (or "all")').setRequired(false),
  )
  .addStringOption((opt) =>
    opt.setName('month').setDescription('Month (YYYY-MM, default: current)').setRequired(false),
  );

export async function autocomplete(interaction) {
  const focused = interaction.options.getFocused();
  const choices = await getClientChoices(focused);
  await interaction.respond(choices);
}

function loadSchedule(clientId, month) {
  const scheduleFile = path.join(__dirname, `../../data/${clientId}/${month}/content-schedule.json`);
  if (!fs.existsSync(scheduleFile)) return null;
  return JSON.parse(fs.readFileSync(scheduleFile, 'utf8'));
}

const STATUS_ICONS = {
  pending: '🟡',
  pending_review: '🔴',
  published: '🟢',
  error: '❌',
};

export async function execute(interaction) {
  const query = interaction.options.getString('client');
  const client = await findClient(query);
  if (!client) {
    await interaction.reply({ content: `Client not found: \`${query}\``, ephemeral: true });
    return;
  }

  const month = interaction.options.getString('month') || getCurrentMonthLabel();
  const action = interaction.options.getString('action') || 'schedule';

  if (action === 'approve') {
    const slug = interaction.options.getString('slug');
    if (!slug) {
      await interaction.reply({ content: 'Provide a slug to approve (or "all").', ephemeral: true });
      return;
    }
    try {
      const { approved } = approveScheduledPost(client.id, slug, month);
      await interaction.reply(`Approved ${approved.length} post(s): ${approved.join(', ')}`);
    } catch (err) {
      await interaction.reply({ content: err.message, ephemeral: true });
    }
    return;
  }

  // Default: show schedule
  const schedule = loadSchedule(client.id, month);
  if (!schedule?.posts?.length) {
    await interaction.reply({ content: `No content schedule found for ${client.name} (${month}).`, ephemeral: true });
    return;
  }

  const lines = schedule.posts.map((p) => {
    const icon = STATUS_ICONS[p.status] || '⚪';
    return `${icon} **${p.publishDate}** ; ${p.title}\n\`${p.slug}\` · ${p.status}`;
  });

  const embed = new EmbedBuilder()
    .setTitle(`Content Schedule ; ${client.name}`)
    .setDescription(lines.join('\n\n'))
    .setFooter({ text: `${month} · 🟢 published · 🟡 pending · 🔴 needs review` })
    .setColor(0x2563eb);

  await interaction.reply({ embeds: [embed] });
}
