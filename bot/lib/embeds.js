/**
 * bot/lib/embeds.js
 * Discord embed builders for SEO data display.
 */

import { EmbedBuilder } from 'discord.js';
import { formatNumber, formatPct, formatPos, delta, pctChange } from '../../lib/utils.js';

const COLORS = {
  info: 0x3498db,
  success: 0x2ecc71,
  warning: 0xf39c12,
  danger: 0xe74c3c,
  neutral: 0x95a5a6,
};

// ─── Client Overview ────────────────────────────────────────────────────────

export function clientListEmbed(clients) {
  const embed = new EmbedBuilder()
    .setTitle('SEO Clients')
    .setColor(COLORS.info)
    .setTimestamp();

  if (!clients.length) {
    embed.setDescription('No clients configured.');
    return embed;
  }

  const lines = clients.map((c) => {
    const status = c.active ? '🟢' : '⏸️';
    return `${status} **${c.name}** ; \`${c.domain}\``;
  });

  embed.setDescription(lines.join('\n'));
  return embed;
}

export function clientInfoEmbed(client, snapshot) {
  const embed = new EmbedBuilder()
    .setTitle(client.name)
    .setColor(COLORS.info)
    .setTimestamp()
    .addFields(
      { name: 'Domain', value: client.domain, inline: true },
      { name: 'Status', value: client.active ? '🟢 Active' : '⏸️ Paused', inline: true },
      { name: 'GSC Property', value: client.gscProperty || 'Not set', inline: true },
    );

  if (client.competitors?.length) {
    embed.addFields({
      name: 'Competitors',
      value: client.competitors.slice(0, 5).join('\n') + (client.competitors.length > 5 ? `\n+${client.competitors.length - 5} more` : ''),
    });
  }

  if (snapshot?.gsc?.current?.summary) {
    const s = snapshot.gsc.current.summary;
    embed.addFields({
      name: `Latest Data (${snapshot.month})`,
      value: `Clicks: **${formatNumber(s.clicks)}** · Impressions: **${formatNumber(s.impressions)}** · CTR: **${formatPct(s.ctr)}** · Avg Pos: **${formatPos(s.position)}**`,
    });
  }

  if (snapshot?.ahrefs) {
    const a = snapshot.ahrefs;
    embed.addFields({
      name: 'Ahrefs',
      value: `DR: **${a.domainRating ?? 'N/A'}** · Referring Domains: **${formatNumber(a.referringDomains)}** · Organic Keywords: **${formatNumber(a.organicKeywords?.length)}**`,
    });
  }

  return embed;
}

// ─── Rankings ───────────────────────────────────────────────────────────────

export function rankingsEmbed(client, gscData) {
  const embed = new EmbedBuilder()
    .setTitle(`Rankings ; ${client.name}`)
    .setColor(COLORS.info)
    .setTimestamp();

  if (!gscData) {
    embed.setDescription('No GSC data available. Run `/run pull-gsc` first.');
    return embed;
  }

  const curr = gscData.current;
  const prev = gscData.previous;
  const r = gscData.ranges;

  // Date range header
  if (r) {
    embed.setDescription(`**${r.current.startDate} → ${r.current.endDate}** vs prior period (${r.previous.startDate} → ${r.previous.endDate})`);
  }

  // Summary
  embed.addFields({
    name: 'Overview',
    value: [
      `Avg Position: **${formatPos(curr.summary.position)}** (was ${formatPos(prev.summary.position)} ; lower is better)`,
      `Clicks: **${formatNumber(curr.summary.clicks)}** (${delta(curr.summary.clicks, prev.summary.clicks)})`,
      `Impressions: **${formatNumber(curr.summary.impressions)}** (${delta(curr.summary.impressions, prev.summary.impressions)})`,
      `CTR: **${formatPct(curr.summary.ctr)}** (was ${formatPct(prev.summary.ctr)})`,
    ].join('\n'),
  });

  // Top queries by clicks
  if (curr.topQueries?.length) {
    const lines = curr.topQueries.slice(0, 15).map((q, i) => {
      const pos = formatPos(q.position);
      return `${i + 1}. **${q.keys?.[0] || q.query || 'unknown'}** ; pos ${pos} · ${formatNumber(q.clicks)} clicks`;
    });
    embed.addFields({ name: 'Top Keywords', value: lines.join('\n') });
  }

  // Quick wins
  if (gscData.quickWins?.length) {
    const lines = gscData.quickWins.slice(0, 8).map((q) => {
      return `• **${q.keys?.[0] || q.query}** ; pos ${formatPos(q.position)} · ${formatNumber(q.impressions)} imp`;
    });
    embed.addFields({ name: '⚡ Quick Wins (pos 5–20, 50+ imp)', value: lines.join('\n') });
  }

  return embed;
}

// ─── Traffic ────────────────────────────────────────────────────────────────

export function trafficEmbed(client, gscData) {
  const embed = new EmbedBuilder()
    .setTitle(`Traffic ; ${client.name}`)
    .setColor(COLORS.info)
    .setTimestamp();

  if (!gscData) {
    embed.setDescription('No GSC data available.');
    return embed;
  }

  const r = gscData.ranges;
  if (r) {
    embed.setDescription(`**${r.current.startDate} → ${r.current.endDate}** vs prior period (${r.previous.startDate} → ${r.previous.endDate})`);
  }

  const curr = gscData.current.summary;
  const prev = gscData.previous.summary;

  const clicksDiff = curr.clicks - prev.clicks;
  const impDiff = curr.impressions - prev.impressions;
  const clickColor = clicksDiff >= 0 ? '📈' : '📉';
  const impColor = impDiff >= 0 ? '📈' : '📉';

  embed.addFields(
    {
      name: `${clickColor} Clicks`,
      value: `**${formatNumber(curr.clicks)}**\n${delta(curr.clicks, prev.clicks)} (${pctChange(curr.clicks, prev.clicks)})`,
      inline: true,
    },
    {
      name: `${impColor} Impressions`,
      value: `**${formatNumber(curr.impressions)}**\n${delta(curr.impressions, prev.impressions)} (${pctChange(curr.impressions, prev.impressions)})`,
      inline: true,
    },
    {
      name: 'CTR',
      value: `**${formatPct(curr.ctr)}** (was ${formatPct(prev.ctr)})`,
      inline: true,
    },
  );

  // Top pages by clicks
  if (gscData.current.topPages?.length) {
    const lines = gscData.current.topPages.slice(0, 10).map((p, i) => {
      const url = (p.keys?.[0] || p.page || '').replace(/^https?:\/\/[^/]+/, '');
      return `${i + 1}. \`${url || '/'}\` ; ${formatNumber(p.clicks)} clicks`;
    });
    embed.addFields({ name: 'Top Pages', value: lines.join('\n') });
  }

  return embed;
}

// ─── Backlinks ──────────────────────────────────────────────────────────────

export function backlinksEmbed(client, ahrefsData) {
  const embed = new EmbedBuilder()
    .setTitle(`Backlinks ; ${client.name}`)
    .setColor(COLORS.info)
    .setTimestamp();

  if (!ahrefsData) {
    embed.setDescription('No Ahrefs data available. Run `/run pull-ahrefs` first.');
    return embed;
  }

  embed.addFields(
    { name: 'Domain Rating', value: `**${ahrefsData.domainRating ?? 'N/A'}**`, inline: true },
    { name: 'Referring Domains', value: `**${formatNumber(ahrefsData.referringDomains)}**`, inline: true },
    { name: 'Ahrefs Rank', value: `**${formatNumber(ahrefsData.ahrefs_rank)}**`, inline: true },
  );

  if (ahrefsData.organicKeywords?.length) {
    const totalTraffic = ahrefsData.organicKeywords.reduce((s, k) => s + (k.sum_traffic || 0), 0);
    embed.addFields({
      name: 'Organic',
      value: `**${ahrefsData.organicKeywords.length}** tracked keywords · est. **${formatNumber(totalTraffic)}** organic traffic`,
    });
  }

  if (ahrefsData.topPages?.length) {
    const lines = ahrefsData.topPages.slice(0, 8).map((p, i) => {
      const url = (p.url || '').replace(/^https?:\/\/[^/]+/, '');
      return `${i + 1}. \`${url || '/'}\` ; ${formatNumber(p.sum_traffic)} traffic · ${formatNumber(p.keywords)} kw`;
    });
    embed.addFields({ name: 'Top Pages (by traffic)', value: lines.join('\n') });
  }

  if (ahrefsData.keywordGaps?.length) {
    const lines = ahrefsData.keywordGaps.slice(0, 8).map((k) => {
      return `• **${k.keyword}** ; vol ${formatNumber(k.volume)} · KD ${k.keyword_difficulty}`;
    });
    embed.addFields({ name: 'Keyword Gaps', value: lines.join('\n') });
  }

  if (ahrefsData.competitorComparison?.length) {
    const lines = ahrefsData.competitorComparison.slice(0, 8).map((row) => {
      const ourPos = row.ourPosition ? `#${row.ourPosition}` : ';';
      const compBest = row.competitors
        .filter((c) => c.position)
        .sort((a, b) => a.position - b.position)[0];
      const compStr = compBest ? `${compBest.domain.split('.')[0]} #${compBest.position}` : ';';
      return `• **${row.keyword}** ; you: ${ourPos} vs ${compStr}`;
    });
    embed.addFields({ name: 'vs Competitors', value: lines.join('\n') });
  }

  return embed;
}

// ─── Technical Audit ────────────────────────────────────────────────────────

export function auditEmbed(client, crawlData) {
  const embed = new EmbedBuilder()
    .setTitle(`Technical Audit ; ${client.name}`)
    .setColor(COLORS.info)
    .setTimestamp();

  if (!crawlData) {
    embed.setDescription('No crawl data available. Run `/run crawl` first.');
    return embed;
  }

  // Summarize issues by type
  const issues = crawlData.issues || crawlData.results || crawlData;
  if (Array.isArray(issues)) {
    const grouped = {};
    for (const issue of issues) {
      const type = issue.type || issue.category || 'other';
      grouped[type] = (grouped[type] || 0) + 1;
    }
    const lines = Object.entries(grouped)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([type, count]) => `• **${type}**: ${count} issue${count > 1 ? 's' : ''}`);
    embed.addFields({ name: 'Issues Found', value: lines.join('\n') || 'No issues found.' });
  } else if (typeof issues === 'object') {
    // Handle object-style crawl data
    const lines = [];
    for (const [key, val] of Object.entries(issues)) {
      if (Array.isArray(val)) {
        lines.push(`• **${key}**: ${val.length} item${val.length !== 1 ? 's' : ''}`);
      } else if (typeof val === 'number') {
        lines.push(`• **${key}**: ${val}`);
      }
    }
    embed.setDescription(lines.join('\n') || 'Crawl data available but no summary format recognized.');
  }

  return embed;
}

// ─── Tasks ──────────────────────────────────────────────────────────────────

export function tasksEmbed(client, tasksData, month) {
  const embed = new EmbedBuilder()
    .setTitle(`Tasks ; ${client.name}`)
    .setColor(COLORS.info)
    .setTimestamp();

  if (!tasksData?.months) {
    embed.setDescription('No tasks data available.');
    return embed;
  }

  const monthData = tasksData.months[month];
  if (!monthData?.tasks?.length) {
    embed.setDescription(`No tasks for ${month}.`);
    return embed;
  }

  const tasks = monthData.tasks;
  const completed = tasks.filter((t) => t.status === 'completed');
  const inProgress = tasks.filter((t) => t.status === 'in_progress' || t.status === 'in-progress');
  const pending = tasks.filter((t) => t.status === 'pending' || t.status === 'not_started' || !t.status);

  embed.addFields({
    name: `Progress (${month})`,
    value: `✅ ${completed.length} completed · 🔄 ${inProgress.length} in progress · ⬜ ${pending.length} pending`,
  });

  // Show top priority tasks
  const showTasks = [...inProgress, ...pending].slice(0, 12);
  if (showTasks.length) {
    const lines = showTasks.map((t) => {
      const icon = t.status === 'in_progress' || t.status === 'in-progress' ? '🔄' : '⬜';
      const title = t.title || t.name || t.description?.slice(0, 60) || 'Untitled';
      return `${icon} ${title}`;
    });
    embed.addFields({ name: 'Upcoming', value: lines.join('\n') });
  }

  return embed;
}

// ─── Alerts ─────────────────────────────────────────────────────────────────

export function alertEmbed(client, title, description, type = 'info') {
  return new EmbedBuilder()
    .setTitle(`${client.name} ; ${title}`)
    .setDescription(description)
    .setColor(COLORS[type] || COLORS.info)
    .setTimestamp();
}

export function rankingAlertEmbed(client, changes) {
  const embed = new EmbedBuilder()
    .setTitle(`📊 Ranking Changes ; ${client.name}`)
    .setColor(COLORS.warning)
    .setTimestamp();

  const improved = changes.filter((c) => c.direction === 'up');
  const dropped = changes.filter((c) => c.direction === 'down');

  if (improved.length) {
    const lines = improved.slice(0, 10).map((c) =>
      `📈 **${c.keyword}** ; ${formatPos(c.oldPos)} → ${formatPos(c.newPos)} (+${Math.abs(c.diff).toFixed(1)})`
    );
    embed.addFields({ name: 'Improved', value: lines.join('\n') });
  }

  if (dropped.length) {
    const lines = dropped.slice(0, 10).map((c) =>
      `📉 **${c.keyword}** ; ${formatPos(c.oldPos)} → ${formatPos(c.newPos)} (${c.diff.toFixed(1)})`
    );
    embed.addFields({ name: 'Dropped', value: lines.join('\n') });
  }

  return embed;
}

export function trafficAlertEmbed(client, curr, prev) {
  const clickChange = ((curr.clicks - prev.clicks) / (prev.clicks || 1)) * 100;
  const impChange = ((curr.impressions - prev.impressions) / (prev.impressions || 1)) * 100;
  const isGood = clickChange >= 0;

  const embed = new EmbedBuilder()
    .setTitle(`${isGood ? '📈' : '📉'} Traffic Change ; ${client.name}`)
    .setColor(isGood ? COLORS.success : COLORS.danger)
    .setDescription([
      `**Clicks:** ${formatNumber(prev.clicks)} → ${formatNumber(curr.clicks)} (${clickChange >= 0 ? '+' : ''}${clickChange.toFixed(1)}%)`,
      `**Impressions:** ${formatNumber(prev.impressions)} → ${formatNumber(curr.impressions)} (${impChange >= 0 ? '+' : ''}${impChange.toFixed(1)}%)`,
    ].join('\n'))
    .setTimestamp();

  return embed;
}

export function pipelineCompleteEmbed(client, month, success) {
  return new EmbedBuilder()
    .setTitle(`${success ? '✅' : '⚠️'} Pipeline Complete ; ${client.name}`)
    .setDescription(`Monthly pipeline for **${month}** has ${success ? 'completed successfully' : 'finished with errors'}.\nReport is ready for review.`)
    .setColor(success ? COLORS.success : COLORS.warning)
    .setTimestamp();
}
