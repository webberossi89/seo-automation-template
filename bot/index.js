/**
 * bot/index.js
 * Discord bot entry point for the SEO system.
 *
 * Registers slash commands, handles interactions, and schedules monitoring.
 *
 * Environment variables:
 *   DISCORD_BOT_TOKEN         ; Bot token from Discord Developer Portal
 *   DISCORD_ALERTS_CHANNEL_ID ; Channel ID for automated alerts
 *   DISCORD_GUILD_ID          ; (optional) Guild ID for faster command registration during dev
 */

import { Client, GatewayIntentBits, Collection, REST, Routes } from 'discord.js';
import cron from 'node-cron';
import 'dotenv/config';

// Import commands
import * as clientCmd from './commands/client.js';
import * as rankingsCmd from './commands/rankings.js';
import * as trafficCmd from './commands/traffic.js';
import * as backlinksCmd from './commands/backlinks.js';
import * as auditCmd from './commands/audit.js';
import * as tasksCmd from './commands/tasks.js';
import * as reportCmd from './commands/report.js';
import * as runCmd from './commands/run.js';
import * as contentCmd from './commands/content.js';

// Import monitor
import { runDailyCheck, runWeeklyAhrefsCheck, runMonthlyPipeline } from './alerts/monitor.js';

const BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;
const ALERTS_CHANNEL_ID = process.env.DISCORD_ALERTS_CHANNEL_ID;
const GUILD_ID = process.env.DISCORD_GUILD_ID;

// Discord is optional ; without a token the process still starts the Express
// dashboard and the node-cron schedules, it just doesn't connect to Discord.

// ─── Client setup ───────────────────────────────────────────────────────────

const client = new Client({
  intents: [GatewayIntentBits.Guilds],
});

// ─── Command registry ───────────────────────────────────────────────────────

const commands = new Collection();
const commandModules = [clientCmd, rankingsCmd, trafficCmd, backlinksCmd, auditCmd, tasksCmd, reportCmd, runCmd, contentCmd];

for (const mod of commandModules) {
  commands.set(mod.data.name, mod);
}

// ─── Register slash commands with Discord ───────────────────────────────────

async function registerCommands() {
  const rest = new REST({ version: '10' }).setToken(BOT_TOKEN);
  const commandData = commandModules.map((mod) => mod.data.toJSON());

  try {
    if (GUILD_ID) {
      // Guild-specific: instant registration (good for dev)
      await rest.put(Routes.applicationGuildCommands(client.application.id, GUILD_ID), { body: commandData });
      console.log(`✓ Registered ${commandData.length} commands (guild: ${GUILD_ID})`);
    } else {
      // Global: can take up to an hour to propagate
      await rest.put(Routes.applicationCommands(client.application.id), { body: commandData });
      console.log(`✓ Registered ${commandData.length} commands (global)`);
    }
  } catch (err) {
    console.error('✗ Failed to register commands:', err.message);
  }
}

// ─── Event handlers ─────────────────────────────────────────────────────────

// Alerts channel is resolved after Discord connects. Cron jobs close over
// this variable so they use the channel once it's available, or stay quiet
// if Discord is disabled.
let alertsChannel = null;

client.once('ready', async () => {
  console.log(`✓ Bot logged in as ${client.user.tag}`);
  client.user.setActivity('your SEO data', { type: 3 }); // "Watching your SEO data"

  await registerCommands();

  if (ALERTS_CHANNEL_ID) {
    try {
      alertsChannel = await client.channels.fetch(ALERTS_CHANNEL_ID);
      console.log(`✓ Alerts channel: #${alertsChannel.name}`);
    } catch (err) {
      console.error(`✗ Could not fetch alerts channel ${ALERTS_CHANNEL_ID}: ${err.message}`);
    }
  }
});

// ─── Scheduled jobs ───────────────────────────────────────────────────────
// Registered at module load so they run regardless of whether Discord connects.

async function cronRun(name, fn) {
  console.log(`[Cron] Running ${name}...`);
  const start = Date.now();
  try {
    await fn();
    const elapsed = Math.round((Date.now() - start) / 1000);
    console.log(`[Cron] ${name} completed (${elapsed}s)`);
  } catch (err) {
    console.error(`[Cron] ${name} error:`, err.message);
    if (alertsChannel) {
      await alertsChannel.send(`⚠️ **Cron Error ; ${name}**\n\`${err.message}\``).catch(() => {});
    }
  }
}

// Daily check at 7am UTC ; GSC + scheduled content publishing
cron.schedule('0 7 * * *', () => {
  cronRun('Daily GSC check', () => runDailyCheck(alertsChannel));
});

// Weekly Ahrefs check ; Mondays at 7:30am UTC (skip first week of month ; pipeline covers it)
cron.schedule('30 7 * * 1', () => {
  const dayOfMonth = new Date().getDate();
  if (dayOfMonth <= 7) {
    console.log('[Cron] Skipping weekly Ahrefs ; monthly pipeline covers this week.');
    return;
  }
  cronRun('Weekly Ahrefs check', () => runWeeklyAhrefsCheck(alertsChannel));
});

// Monthly pipeline ; 1st of each month at 8am UTC
cron.schedule('0 8 1 * *', () => {
  cronRun('Monthly pipeline', () => runMonthlyPipeline(alertsChannel));
});

console.log('✓ Scheduled: daily GSC (7am), weekly Ahrefs (Mon 7:30am), monthly pipeline (1st 8am)');

client.on('interactionCreate', async (interaction) => {
  // Autocomplete
  if (interaction.isAutocomplete()) {
    const command = commands.get(interaction.commandName);
    if (command?.autocomplete) {
      try {
        await command.autocomplete(interaction);
      } catch (err) {
        console.error(`Autocomplete error (${interaction.commandName}):`, err.message);
      }
    }
    return;
  }

  // Modal submissions
  if (interaction.isModalSubmit()) {
    if (interaction.customId === 'client-add-modal') {
      try {
        await clientCmd.handleAddModal(interaction);
      } catch (err) {
        console.error('Modal error:', err.message);
        if (!interaction.replied) {
          await interaction.reply({ content: `Error: ${err.message}`, ephemeral: true });
        }
      }
    }
    return;
  }

  // Slash commands
  if (interaction.isChatInputCommand()) {
    const command = commands.get(interaction.commandName);
    if (!command) return;

    try {
      await command.execute(interaction);
    } catch (err) {
      console.error(`Command error (${interaction.commandName}):`, err.message);
      const reply = { content: `Error: ${err.message}`, ephemeral: true };
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp(reply);
      } else {
        await interaction.reply(reply);
      }
    }
  }
});

// ─── Start ──────────────────────────────────────────────────────────────────

if (BOT_TOKEN) {
  client.login(BOT_TOKEN);
} else {
  console.log('⚠ DISCORD_BOT_TOKEN not set ; skipping Discord login (dashboard + cron still running)');
}

// Run the Express dashboard in the same process so it shares the Railway
// volume mounted at /app/data ; volumes cannot be shared across services,
// so the dashboard must live alongside the bot to serve report PDFs.
// The dashboard also exposes /health on the same port.
await import('../scripts/dashboard.js');

export { client };
