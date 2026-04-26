/**
 * lib/validate.js
 * Pre-flight validation for env vars and client config.
 * Call before pipeline runs or bot startup to fail fast with clear errors.
 */

import fs from 'fs';

/**
 * Validate required environment variables.
 * @param {'bot'|'pipeline'} mode - bot needs Discord vars, pipeline needs all API keys
 * @returns {{ ok: boolean, errors: string[], warnings: string[] }}
 */
export function validateEnv(mode = 'pipeline') {
  const errors = [];
  const warnings = [];

  // Always required
  const required = [
    ['ANTHROPIC_API_KEY', 'Claude AI analysis'],
  ];

  // Pipeline-specific
  if (mode === 'pipeline') {
    required.push(
      ['AHREFS_API_KEY', 'Ahrefs data pull'],
      ['DATAFORSEO_LOGIN', 'DataForSEO technical crawl'],
      ['DATAFORSEO_PASSWORD', 'DataForSEO technical crawl'],
      ['RESEND_API_KEY', 'Report email delivery'],
      ['RESEND_FROM_EMAIL', 'Report email delivery'],
    );
  }

  for (const [key, purpose] of required) {
    if (!process.env[key]) {
      errors.push(`${key} is not set (needed for: ${purpose})`);
    }
  }

  // Optional but important
  if (!process.env.GITHUB_TOKEN) {
    warnings.push('GITHUB_TOKEN not set ; scheduled content publishing will not work');
  }

  // Discord vars are optional ; if missing, the bot process still starts
  // (dashboard + cron schedules run), it just won't connect to Discord.
  if (mode === 'bot') {
    if (!process.env.DISCORD_BOT_TOKEN) {
      warnings.push('DISCORD_BOT_TOKEN not set ; Discord bot will not connect (dashboard + cron still run)');
    }
    if (!process.env.DISCORD_GUILD_ID) {
      warnings.push('DISCORD_GUILD_ID not set ; Discord command registration disabled');
    }
  }
  if (!process.env.DISCORD_ALERTS_CHANNEL_ID) {
    warnings.push('DISCORD_ALERTS_CHANNEL_ID not set ; monitoring alerts will be disabled');
  }

  return { ok: errors.length === 0, errors, warnings };
}

/**
 * Validate client config for required fields.
 * @param {object[]} clients - array of client configs
 * @returns {{ ok: boolean, errors: string[], warnings: string[] }}
 */
export function validateClients(clients) {
  const errors = [];
  const warnings = [];

  if (!clients?.length) {
    errors.push('No clients configured in config/clients.js');
    return { ok: false, errors, warnings };
  }

  for (const c of clients) {
    const prefix = `Client "${c.name || c.id || 'unknown'}"`;

    // Required fields
    if (!c.id) errors.push(`${prefix}: missing "id"`);
    if (!c.domain) errors.push(`${prefix}: missing "domain"`);
    if (!c.gscProperty) errors.push(`${prefix}: missing "gscProperty"`);

    // Service account key must exist on disk
    if (c.serviceAccountKey && !fs.existsSync(c.serviceAccountKey)) {
      warnings.push(`${prefix}: serviceAccountKey "${c.serviceAccountKey}" not found on disk`);
    }

    // Report recipients
    if (!c.reportRecipients?.length) {
      warnings.push(`${prefix}: no reportRecipients ; report delivery will fail`);
    }
    if (!c.reviewRecipient) {
      warnings.push(`${prefix}: no reviewRecipient ; review emails will fail`);
    }

    // Active clients should have all config
    if (c.active !== false) {
      if (!c.businessDescription) {
        warnings.push(`${prefix}: no businessDescription ; AI analysis quality will be poor`);
      }
      if (!c.targetKeywords?.length) {
        warnings.push(`${prefix}: no targetKeywords ; content calendar will lack direction`);
      }
      if (!c.competitors?.length) {
        warnings.push(`${prefix}: no competitors ; gap analysis will be empty`);
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

/**
 * Run all validations and print results.
 * @param {'bot'|'pipeline'} mode
 * @param {object[]} clients
 * @returns {boolean} true if no critical errors
 */
export function runValidation(mode, clients) {
  console.log('\n── Pre-flight checks ──────────────────────────────────────────');

  const envResult = validateEnv(mode);
  const clientResult = validateClients(clients);

  const allErrors = [...envResult.errors, ...clientResult.errors];
  const allWarnings = [...envResult.warnings, ...clientResult.warnings];

  if (allErrors.length) {
    console.log('\n✗ ERRORS (must fix before running):');
    allErrors.forEach((e) => console.log(`  ✗ ${e}`));
  }

  if (allWarnings.length) {
    console.log('\n⚠ WARNINGS:');
    allWarnings.forEach((w) => console.log(`  ⚠ ${w}`));
  }

  if (!allErrors.length && !allWarnings.length) {
    console.log('  ✓ All checks passed');
  }

  console.log('───────────────────────────────────────────────────────────────\n');

  return allErrors.length === 0;
}
