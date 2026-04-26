/**
 * bot/commands/client.js
 * /client add | list | info | pause | resume
 */

import { SlashCommandBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder } from 'discord.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getClients, findClient, getClientSnapshot, getLatestMonth, getClientChoices } from '../lib/data.js';
import { clientListEmbed, clientInfoEmbed } from '../lib/embeds.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '../..');
const DATA_DIR = path.join(ROOT, 'data');
const ASSETS_DIR = path.join(ROOT, 'assets');
const CLIENTS_PATH = path.join(ROOT, 'config/clients.js');

export const data = new SlashCommandBuilder()
  .setName('client')
  .setDescription('Manage SEO clients')
  .addSubcommand((sub) =>
    sub.setName('list').setDescription('List all clients'),
  )
  .addSubcommand((sub) =>
    sub
      .setName('info')
      .setDescription('Show client details')
      .addStringOption((opt) =>
        opt.setName('client').setDescription('Client ID or name').setRequired(true).setAutocomplete(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('pause')
      .setDescription('Pause a client')
      .addStringOption((opt) =>
        opt.setName('client').setDescription('Client ID or name').setRequired(true).setAutocomplete(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('resume')
      .setDescription('Resume a paused client')
      .addStringOption((opt) =>
        opt.setName('client').setDescription('Client ID or name').setRequired(true).setAutocomplete(true),
      ),
  )
  .addSubcommand((sub) =>
    sub.setName('add').setDescription('Add a new client (opens a form)'),
  );

export async function autocomplete(interaction) {
  const focused = interaction.options.getFocused();
  const choices = await getClientChoices(focused);
  await interaction.respond(choices);
}

export async function execute(interaction) {
  const sub = interaction.options.getSubcommand();

  if (sub === 'list') {
    const clients = await getClients();
    await interaction.reply({ embeds: [clientListEmbed(clients)] });
    return;
  }

  if (sub === 'info') {
    const query = interaction.options.getString('client');
    const client = await findClient(query);
    if (!client) {
      await interaction.reply({ content: `Client not found: \`${query}\``, ephemeral: true });
      return;
    }
    const month = getLatestMonth(client.id);
    const snapshot = month ? getClientSnapshot(client.id, month) : null;
    await interaction.reply({ embeds: [clientInfoEmbed(client, snapshot)] });
    return;
  }

  if (sub === 'pause' || sub === 'resume') {
    const query = interaction.options.getString('client');
    const client = await findClient(query);
    if (!client) {
      await interaction.reply({ content: `Client not found: \`${query}\``, ephemeral: true });
      return;
    }

    const newStatus = sub === 'pause' ? false : true;
    if (client.active === newStatus) {
      await interaction.reply({ content: `**${client.name}** is already ${newStatus ? 'active' : 'paused'}.`, ephemeral: true });
      return;
    }

    // Read and update clients.js
    try {
      const raw = fs.readFileSync(CLIENTS_PATH, 'utf8');
      // Find this client's active field and toggle it
      // We look for the pattern: id: 'client-id', ... active: true/false
      const regex = new RegExp(`(id:\\s*'${client.id}'[\\s\\S]*?active:\\s*)(?:true|false)`, 'm');
      const updated = raw.replace(regex, `$1${newStatus}`);
      if (updated === raw) {
        await interaction.reply({ content: `Could not update config for **${client.name}**. Check clients.js manually.`, ephemeral: true });
        return;
      }
      fs.writeFileSync(CLIENTS_PATH, updated);
      await interaction.reply({ content: `${newStatus ? '🟢' : '⏸️'} **${client.name}** is now ${newStatus ? 'active' : 'paused'}.` });
    } catch (err) {
      await interaction.reply({ content: `Error updating config: ${err.message}`, ephemeral: true });
    }
    return;
  }

  if (sub === 'add') {
    const modal = new ModalBuilder()
      .setCustomId('client-add-modal')
      .setTitle('Add New SEO Client');

    const idInput = new TextInputBuilder()
      .setCustomId('client-id')
      .setLabel('Client ID (slug, e.g. acme-plumbing)')
      .setStyle(TextInputStyle.Short)
      .setRequired(true);

    const nameInput = new TextInputBuilder()
      .setCustomId('client-name')
      .setLabel('Display Name')
      .setStyle(TextInputStyle.Short)
      .setRequired(true);

    const domainInput = new TextInputBuilder()
      .setCustomId('client-domain')
      .setLabel('Domain (e.g. acmeplumbing.com)')
      .setStyle(TextInputStyle.Short)
      .setRequired(true);

    const descInput = new TextInputBuilder()
      .setCustomId('client-description')
      .setLabel('Business Description')
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(true)
      .setPlaceholder('What does the business do, who do they serve, core services/USP?');

    const extrasInput = new TextInputBuilder()
      .setCustomId('client-extras')
      .setLabel('Competitors & Keywords (comma-sep, one per line)')
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(false)
      .setPlaceholder('Competitors: comp1.com, comp2.com\nKeywords: seo agency, local seo\nGSC: sc-domain:example.com\nEmails: client@email.com');

    modal.addComponents(
      new ActionRowBuilder().addComponents(idInput),
      new ActionRowBuilder().addComponents(nameInput),
      new ActionRowBuilder().addComponents(domainInput),
      new ActionRowBuilder().addComponents(descInput),
      new ActionRowBuilder().addComponents(extrasInput),
    );

    await interaction.showModal(modal);
  }
}

/**
 * Handle the client-add modal submission.
 */
export async function handleAddModal(interaction) {
  const id = interaction.fields.getTextInputValue('client-id').trim().toLowerCase().replace(/\s+/g, '-');
  const name = interaction.fields.getTextInputValue('client-name').trim();
  const domain = interaction.fields.getTextInputValue('client-domain').trim();
  const description = interaction.fields.getTextInputValue('client-description').trim();
  const extras = interaction.fields.getTextInputValue('client-extras')?.trim() || '';

  // Parse extras
  let competitors = [];
  let targetKeywords = [];
  let gscProperty = `sc-domain:${domain}`;
  let reportRecipients = [];

  for (const line of extras.split('\n')) {
    const [key, ...valParts] = line.split(':');
    const val = valParts.join(':').trim();
    if (!val) continue;
    const k = key.trim().toLowerCase();
    if (k === 'competitors') competitors = val.split(',').map((s) => s.trim()).filter(Boolean);
    else if (k === 'keywords') targetKeywords = val.split(',').map((s) => s.trim()).filter(Boolean);
    else if (k === 'gsc') gscProperty = val;
    else if (k === 'emails') reportRecipients = val.split(',').map((s) => s.trim()).filter(Boolean);
  }

  // Check for duplicate
  const existing = await getClients();
  if (existing.find((c) => c.id === id)) {
    await interaction.reply({ content: `Client \`${id}\` already exists.`, ephemeral: true });
    return;
  }

  // Create folder structure
  const dataDir = path.join(DATA_DIR, id);
  const assetsDir = path.join(ASSETS_DIR, id);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });

  // Initialize tasks.json
  const tasksPath = path.join(dataDir, 'tasks.json');
  if (!fs.existsSync(tasksPath)) {
    fs.writeFileSync(tasksPath, JSON.stringify({ clientId: id, months: {} }, null, 2));
  }

  // Append to clients.js
  const competitorsStr = competitors.map((s) => `      '${s}'`).join(',\n');
  const keywordsStr = targetKeywords.map((s) => `      '${s}'`).join(',\n');
  const recipientsStr = reportRecipients.map((s) => `      '${s}'`).join(',\n');

  const entry = `  {
    id: '${id}',
    name: '${name}',
    domain: '${domain}',
    gscProperty: '${gscProperty}',
    serviceAccountKey: './keys/gsc-service-account.json',
    competitors: [
${competitorsStr}
    ],
    branding: {
      logo: './assets/${id}/logo.png',
      primaryColor: '#000000',
      accentColor: '#ffffff',
    },
    reportRecipients: [
${recipientsStr}
    ],
    reviewRecipient: 'you@your-agency.com',
    businessDescription: '${description.replace(/'/g, "\\'")}',
    targetKeywords: [
${keywordsStr}
    ],
    ahrefsTargetCountry: 'us',
    locationCode: 2840,
    contentCalendarArticles: 8,
    active: true,
  },`;

  try {
    const raw = fs.readFileSync(CLIENTS_PATH, 'utf8');
    // Insert before the closing ];
    const updated = raw.replace(/\n];/, `\n${entry}\n];`);
    fs.writeFileSync(CLIENTS_PATH, updated);

    await interaction.reply({
      content: [
        `✅ **${name}** added to the SEO system.`,
        `• ID: \`${id}\``,
        `• Domain: \`${domain}\``,
        `• Data folder: \`data/${id}/\``,
        '',
        '**Next steps:**',
        `1. Add logo → \`assets/${id}/logo.png\``,
        `2. Set up GSC service account access if needed`,
        `3. Run \`/run ${id}\` to generate the first report`,
      ].join('\n'),
    });
  } catch (err) {
    await interaction.reply({ content: `Error writing config: ${err.message}`, ephemeral: true });
  }
}
