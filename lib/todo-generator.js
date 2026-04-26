/**
 * lib/todo-generator.js
 * Formats a month's SEO analysis output into a markdown to-do document
 * optimized for handing to Claude Code (or any capable agent) to execute.
 *
 * Manual-mode clients don't have a Next.js repo under our control, don't
 * get auto-PRs, and don't get scheduled auto-publish. Instead, the same
 * full audit produces a structured task brief the operator hands to
 * Claude Code to execute wherever the content actually lives
 * (WordPress, Webflow, Shopify, Framer, etc.).
 *
 * Output is intentionally verbose: per-task context, concrete inputs,
 * ordered steps, and acceptance criteria ; so the downstream agent can
 * execute each task without needing to re-derive context from raw data.
 */

/**
 * Build the markdown todo document for a single client + month.
 *
 * @param {object} client - client config
 * @param {string} monthLabel
 * @param {object} ctx - bundle of audit outputs
 * @param {object} ctx.analysis - analysis.json
 * @param {object} ctx.gsc - gsc.json
 * @param {object} ctx.ahrefs - ahrefs.json
 * @param {object} ctx.crawl - crawl.json
 * @param {object} [ctx.backlinks] - backlinks.json
 * @param {object} [ctx.serpFeatures] - serp-features.json
 * @param {object} [ctx.serpIntel] - serp-intel.json
 * @returns {string} markdown
 */
export function generateTodoDocument(client, monthLabel, ctx) {
  const { analysis, gsc, ahrefs, crawl, backlinks, serpFeatures, serpIntel } = ctx;
  const tasks = analysis?.taskList || [];
  const contentCalendar = analysis?.contentCalendar || [];

  const sections = [];

  sections.push(headerSection(client, monthLabel, gsc, ahrefs));
  sections.push(contextSection(client, crawl, backlinks, serpFeatures));

  if (serpIntel?.gaps?.length) {
    sections.push(serpIntelSection(serpIntel));
  }

  // Task sections grouped by priority
  const byPriority = groupTasks(tasks);
  if (byPriority.high.length)   sections.push(prioritySection('Priority 1 ; High (ship this month)', byPriority.high, ctx));
  if (byPriority.medium.length) sections.push(prioritySection('Priority 2 ; Medium', byPriority.medium, ctx));
  if (byPriority.low.length)    sections.push(prioritySection('Priority 3 ; Low (nice-to-have)', byPriority.low, ctx));

  if (contentCalendar.length) {
    sections.push(contentCalendarSection(contentCalendar, client));
  }

  sections.push(closingSection(client));

  return sections.join('\n\n---\n\n');
}

// ── Section builders ────────────────────────────────────────────────────────

function headerSection(client, monthLabel, gsc, ahrefs) {
  const cur = gsc?.current?.summary || {};
  const prev = gsc?.previous?.summary || {};
  const clickDelta = cur.clicks != null && prev.clicks != null
    ? ((cur.clicks - prev.clicks) / Math.max(prev.clicks, 1) * 100).toFixed(0)
    : 'n/a';
  const imprDelta = cur.impressions != null && prev.impressions != null
    ? ((cur.impressions - prev.impressions) / Math.max(prev.impressions, 1) * 100).toFixed(0)
    : 'n/a';
  return `# Monthly SEO Tasks ; ${client.name} ; ${monthLabel}

> Generated for Claude Code (or equivalent agent) to execute. Every task below has complete context, inputs, and acceptance criteria. Work through them in priority order. Nothing is ambiguous ; if a step says "update the meta title on https://example.com/page", go directly to that URL and edit it.

**Client:** ${client.name}
**Domain:** ${client.domain}
**Month:** ${monthLabel}
**Generated:** ${new Date().toISOString().slice(0, 10)}

**Live GSC metrics (last 28 days):**
- Clicks: ${cur.clicks ?? 'n/a'} (${clickDelta}% MoM)
- Impressions: ${cur.impressions ?? 'n/a'} (${imprDelta}% MoM)
- CTR: ${cur.ctr != null ? (cur.ctr * 100).toFixed(2) + '%' : 'n/a'}
- Avg position: ${cur.position?.toFixed(1) ?? 'n/a'}

**Ahrefs domain snapshot:**
- Domain Rating: ${ahrefs?.domainRating ?? 'n/a'}
- Referring domains: ${ahrefs?.referringDomains ?? 'n/a'}
- Organic keywords tracked: ${ahrefs?.organicKeywords?.length ?? 0}`;
}

function serpIntelSection(serpIntel) {
  const rows = serpIntel.gaps.map((g) => {
    const gapType = g.gap?.type || 'n/a';
    const rank = g.clientRanking ? `#${g.clientRanking}` : 'not in top 10';
    const competitor = g.topCompetitor
      ? `${g.topCompetitor.domain} #${g.topCompetitor.position}`
      : '';
    const action = g.recommendedTask ? g.recommendedTask.split('.')[0] : '(none)';
    return `| \`${g.keyword}\` | ${g.source || 'n/a'} | ${rank} | ${gapType} | ${competitor} | ${action} |`;
  });

  const actionable = serpIntel.gaps.filter((g) => g.recommendedTask && g.gap?.type !== 'none' && g.gap?.type !== 'no_data');

  return `## Money Keyword SERP Gaps

Live top-10 SERP pulled for each money keyword. Architecture gaps detected (competitor has a page type the client does not) are flagged here and also appear as high-priority tasks in the section below.

**${actionable.length} actionable gap(s)** out of ${serpIntel.gaps.length} money keywords scanned.

| Keyword | Source | Client rank | Gap | Top competitor | Recommended action |
|---|---|---|---|---|---|
${rows.join('\n')}

**Legend:**
- \`source\`: \`ahrefs\` (cached) or \`dataforseo\` (live, used when Ahrefs has no data for the query)
- \`missing_service_loc\` / \`missing_location_page\`: top SERP has a city-specific page, client doesn't ; build one
- \`winnable_with_city_page\`: top SERP is generic homepages, dedicated city page should outrank them
- \`mixed_or_authority\`: architecture is mixed across top 10; content changes alone won't move rank, needs links
- \`content_depth\`: query is informational (top is blogs/guides), needs long-form content
- \`none\`: already ranking in top 10`;
}

function contextSection(client, crawl, backlinks, serpFeatures) {
  const parts = ['## Client Brief', '', client.businessDescription || '(no business description configured)', '', '## Target Keywords', ''];
  const keywords = client.targetKeywords || [];
  if (keywords.length) {
    parts.push(...keywords.map((kw) => `- \`${kw}\``));
  } else {
    parts.push('_(no target keywords configured)_');
  }

  if (client.writingGuide) {
    parts.push('', '## Writing Guide', '', '```', client.writingGuide.slice(0, 2000) + (client.writingGuide.length > 2000 ? '\n...[truncated ; see client.writingGuide in config]' : ''), '```');
  }

  // Key site-wide audit signals the agent needs upfront
  const signals = [];
  if (crawl?.schemaAudit) {
    const sa = crawl.schemaAudit;
    signals.push(`- Schema score: ${sa.schemaScore}/100 | FAQPage: ${sa.hasFAQSchema ? '✓' : '✗'} | Brand entity: ${sa.hasBrandEntity ? '✓' : '✗'}`);
  }
  if (crawl?.technicalAudit?.summary) {
    const ta = crawl.technicalAudit.summary;
    signals.push(`- Technical audit: ${ta.totalIssues} issues (${ta.errorCount} errors, ${ta.warningCount} warnings, ${ta.noticeCount} notices)`);
  }
  if (crawl?.internalLinking) {
    const il = crawl.internalLinking;
    signals.push(`- Internal linking: ${il.orphans.length} orphan pages, ${il.thinlyLinked.length} thinly-linked`);
  }
  if (crawl?.pageSpeed) {
    signals.push(`- Core Web Vitals: avg mobile ${crawl.pageSpeed.avgMobileScore}/100, ${crawl.pageSpeed.urlsFailingMobileCWV} URL(s) with poor CWV`);
  }
  if (crawl?.eeat) {
    signals.push(`- E-E-A-T score: ${crawl.eeat.score}/100 | ${crawl.eeat.issues.length} issue(s)`);
  }
  if (backlinks) {
    signals.push(`- Backlinks: ${backlinks.ourRefdomainCount} refdomains (${backlinks.velocityMoM >= 0 ? '+' : ''}${backlinks.velocityMoM} MoM) | ${backlinks.prospectCount} enriched prospects available`);
  }
  if (serpFeatures) {
    signals.push(`- AI Overview presence: ${serpFeatures.aiOverviewCount}/${serpFeatures.successCount} target keywords | client cited on ${serpFeatures.aiCitingClient}`);
  }

  if (signals.length) {
    parts.push('', '## Site-Wide Audit Signals', '', ...signals);
  }

  return parts.join('\n');
}

function groupTasks(tasks) {
  const groups = { high: [], medium: [], low: [] };
  for (const t of tasks) {
    const p = (t.priority || 'medium').toLowerCase();
    if (groups[p]) groups[p].push(t);
    else groups.medium.push(t);
  }
  return groups;
}

function prioritySection(heading, tasks, ctx) {
  const lines = [`## ${heading}`, ''];
  tasks.forEach((task, i) => {
    lines.push(renderTask(task, i + 1, ctx));
    lines.push('');
  });
  return lines.join('\n');
}

/**
 * Render a single task as a markdown section with inputs + steps +
 * acceptance criteria. The shape of each subsection depends on the
 * implementSpec.action so the downstream agent gets context tailored
 * to the task type.
 */
function renderTask(task, idx, ctx) {
  const action = task.implementSpec?.action || 'general';
  const title = task.task || `Task ${idx}`;
  const lines = [
    `### Task ${idx}: ${title}`,
    '',
    `**Type:** \`${action}\`  `,
    `**Priority:** ${task.priority || 'medium'}  `,
    `**Implementable:** ${task.implementable ? 'yes' : 'manual'}`,
    '',
    `**Rationale:** ${task.rationale || '(no rationale provided)'}`,
    '',
  ];

  const spec = task.implementSpec || {};
  // Per-action tailored blocks
  switch (action) {
    case 'content':
      lines.push(...contentBlock(spec));
      break;
    case 'meta':
      lines.push(...metaBlock(spec));
      break;
    case 'schema':
      lines.push(...schemaBlock(spec));
      break;
    case 'technical':
      lines.push(...technicalBlock(spec, ctx));
      break;
    case 'refresh':
      lines.push(...refreshBlock(spec, ctx));
      break;
    case 'consolidate':
      lines.push(...consolidateBlock(spec));
      break;
    case 'internal-linking':
      lines.push(...internalLinkingBlock(spec));
      break;
    case 'performance':
      lines.push(...performanceBlock(spec));
      break;
    case 'link-building':
      lines.push(...linkBuildingBlock(spec));
      break;
    case 'eeat':
      lines.push(...eeatBlock(spec));
      break;
    case 'topical-authority':
      lines.push(...topicalAuthorityBlock(spec));
      break;
    case 'llms-txt':
      lines.push(...llmsTxtBlock(spec));
      break;
    case 'answer-format':
      lines.push(...answerFormatBlock(spec));
      break;
    case 'serp-feature':
      lines.push(...serpFeatureBlock(spec));
      break;
    default:
      lines.push('**Steps:** follow the rationale above; no structured spec provided.');
  }

  return lines.join('\n');
}

// ── Per-action blocks ──────────────────────────────────────────────────────

function contentBlock(spec) {
  return [
    `**Inputs:**`,
    `- Title: ${spec.title || '(not set)'}`,
    `- Target keyword: \`${spec.targetKeyword || '(not set)'}\``,
    `- Content type: ${spec.contentType || 'blog post'}`,
    `- AI format: ${spec.aiFormat || 'standard'}`,
    `- Week: ${spec.week || 'n/a'}`,
    '',
    `**Required sections (non-negotiable, every article):**`,
    `1. TL;DR opener ; first paragraph 40-120 words, direct answer to the article's main question.`,
    `2. FAQ block at the end with 4-6 \`<h3>Q</h3><p>A</p>\` pairs.`,
    `3. At least one structured element ; numbered list, comparison table, or definition list.`,
    '',
    `**Acceptance criteria:**`,
    `- Title ≤ 60 chars, primary keyword in first 100 words and at least one H2.`,
    `- Meta description 110–158 chars, benefit-driven.`,
    `- Minimum 900 words body.`,
    `- Published on the client's site at the correct path.`,
    `- FAQPage schema present on the live page.`,
  ];
}

function metaBlock(spec) {
  return [
    `**Inputs:**`,
    `- Page URL: ${spec.url}`,
    `- Page name: ${spec.pageName || '(derived from URL)'}`,
    '',
    `**Steps:**`,
    `1. Open the target URL on the client's CMS.`,
    `2. Update the SEO/meta title to 50–60 chars, benefit-driven, primary keyword near the front.`,
    `3. Update the meta description to 110–158 chars, ending with a soft action prompt.`,
    `4. Save + publish. Confirm the live page reflects the change.`,
    '',
    `**Acceptance criteria:**`,
    `- \`<title>\` on the live page is 50–60 chars.`,
    `- Meta description on the live page is 110–158 chars.`,
    `- No duplicate title/description with another page on the site.`,
  ];
}

function schemaBlock(spec) {
  return [
    `**Inputs:**`,
    `- Schema type: \`${spec.schemaType}\``,
    `- Target URL: ${spec.targetUrl || '(homepage)'}`,
    `- Reason: ${spec.reason || ''}`,
    '',
    `**Steps:**`,
    `1. Generate a valid JSON-LD block for \`${spec.schemaType}\` (use https://validator.schema.org to verify).`,
    `2. Inject as \`<script type="application/ld+json">\` in the \`<head>\` of the target page (or globally for site-wide schemas like Organization/WebSite).`,
    `3. Deploy and verify in Google's Rich Results Test.`,
    '',
    `**Acceptance criteria:**`,
    `- Rich Results Test shows the schema detected and valid.`,
    `- No validation errors in schema.org validator.`,
  ];
}

function technicalBlock(spec, ctx) {
  const ta = ctx?.crawl?.technicalAudit;
  const samples = ta?.issueSamples?.[spec.issueKind] || [];
  return [
    `**Inputs:**`,
    `- Issue kind: \`${spec.issueKind}\``,
    `- Scope: ${spec.scope || 'site-wide'}`,
    `- URL: ${spec.url || '(site-wide)'}`,
    samples.length ? `- Sample affected pages:\n${samples.slice(0, 5).map((s) => `  - ${s.url}`).join('\n')}` : '',
    '',
    `**Steps:**`,
    `1. Locate the file/template that controls this behavior on the client's site.`,
    `2. Apply the fix (e.g. update sitemap base URL, shorten titles, add OG defaults).`,
    `3. Deploy + verify live pages are corrected.`,
    '',
    `**Acceptance criteria:**`,
    `- Re-run an Ahrefs Site Audit and confirm the issue count for \`${spec.issueKind}\` has dropped.`,
    `- Affected URLs pass a spot-check in the browser.`,
  ].filter(Boolean);
}

function refreshBlock(spec, ctx) {
  return [
    `**Inputs:**`,
    `- URL to refresh: ${spec.url}`,
    spec.decaySignal ? `- Decay signal: impressions dropped ${spec.decaySignal.impressionDropPct}% (prior ${spec.decaySignal.priorImpressions})` : '',
    spec.refreshApproach ? `- Refresh approach: \`${spec.refreshApproach}\`` : '',
    '',
    `**Steps:**`,
    `1. Pull the current content from the live URL.`,
    `2. Update stats / data references to the current year. Strengthen the intro into a TL;DR opener (40-120 words).`,
    `3. Add or expand an FAQ section (min 5 Q&A pairs) at the end.`,
    `4. Add at least one numbered list or comparison table if missing.`,
    `5. Keep slug + core topic intact. Target +15-25% length with more depth.`,
    `6. Publish. Request re-indexing via GSC URL Inspection.`,
    '',
    `**Acceptance criteria:**`,
    `- Live page has a TL;DR opener in the first paragraph.`,
    `- FAQ block present with 5+ Q&A pairs.`,
    `- \`dateModified\` is the current date.`,
    `- URL Inspection in GSC shows "URL is on Google" after re-crawl.`,
  ].filter(Boolean);
}

function consolidateBlock(spec) {
  return [
    `**Inputs:**`,
    `- Cannibalized query: "${spec.query}"`,
    `- Pages competing: ${(spec.pages || []).join(', ')}`,
    `- Canonical choice: ${spec.canonicalPage}`,
    `- Approach: \`${spec.approach}\``,
    '',
    `**Steps (approach: ${spec.approach}):**`,
    spec.approach === 'merge'
      ? `1. Copy unique content from non-canonical pages into the canonical page.\n2. 301 redirect each non-canonical page to the canonical URL.\n3. Update any internal links pointing to the old URLs.`
      : spec.approach === 'differentiate'
      ? `1. Rewrite non-canonical pages to target different query intent (e.g. different stage of buyer journey).\n2. Make the canonical page the definitive resource for the target query.\n3. Internal-link the differentiated pages to the canonical.`
      : `1. Confirm the non-canonical page has thin or low-intent content.\n2. 301 redirect it to the canonical page.\n3. Remove or update any internal links to the old URL.`,
    '',
    `**Acceptance criteria:**`,
    `- Only one page on the site targets the cannibalized query.`,
    `- GSC shows impressions consolidating onto the canonical URL over 4-6 weeks.`,
  ];
}

function internalLinkingBlock(spec) {
  return [
    `**Inputs:**`,
    `- Orphan page: ${spec.orphanPath}`,
    `- Suggested source pages: ${(spec.suggestedSources || []).join(', ')}`,
    '',
    `**Steps:**`,
    `1. Read the orphan page to identify its topic + target keyword.`,
    `2. For each suggested source page, find a paragraph where the orphan page is contextually relevant.`,
    `3. Insert a contextual link with natural anchor text (descriptive, not "click here").`,
    `4. Deploy.`,
    '',
    `**Acceptance criteria:**`,
    `- Orphan page has at least 3 new contextual inbound links from relevant pages.`,
    `- Link anchors are descriptive, not generic.`,
  ];
}

function performanceBlock(spec) {
  return [
    `**Inputs:**`,
    `- URL: ${spec.url}`,
    `- Failing metric: ${spec.metric}`,
    `- Current: ${spec.currentValue} | Target: ${spec.targetValue}`,
    spec.topOpportunities?.length ? `- Opportunities:\n${spec.topOpportunities.map((o) => `  - ${o}`).join('\n')}` : '',
    '',
    `**Steps:**`,
    `1. Run PageSpeed Insights on the URL: https://pagespeed.web.dev/analysis?url=${encodeURIComponent(spec.url || '')}`,
    `2. Work through the opportunities in order of savings.`,
    `3. Re-test after each change. Target field data (CrUX), not just lab.`,
    '',
    `**Acceptance criteria:**`,
    `- \`${spec.metric}\` moves from the current failing range into "good" territory on mobile.`,
    `- Overall Lighthouse performance score ≥ 80 on mobile.`,
  ].filter(Boolean);
}

function linkBuildingBlock(spec) {
  const targets = spec.targets || [];
  return [
    `**Inputs:**`,
    `- Strategy: \`${spec.strategy}\``,
    `- Monthly goal: ${spec.goalLinksThisMonth} links`,
    '',
    `**Target prospects (${targets.length}):**`,
    targets.length
      ? targets.map((t, i) => `${i + 1}. **${t.domain}** (DR ${t.dr})${t.sourceUrl ? `\n   - They already link here: ${t.sourceUrl}\n   - Anchor used: "${t.anchor}"` : ''}${t.ourTargetPage ? `\n   - Pitch for our page: \`${t.ourTargetPage}\`` : ''}${t.reason ? `\n   - Reason: ${t.reason}` : ''}`).join('\n\n')
      : '_(no specific targets provided ; see rationale)_',
    '',
    `**Steps (strategy: ${spec.strategy}):**`,
    strategyStepsFor(spec.strategy),
    '',
    `**Acceptance criteria:**`,
    `- At least ${Math.ceil((spec.goalLinksThisMonth || 3) / 2)} placements this month (half the target is acceptable).`,
    `- Each new link tracked in Ahrefs within 60 days.`,
  ];
}

function strategyStepsFor(strategy) {
  switch (strategy) {
    case 'directory-submit':
      return `1. Create/claim a profile on each target directory.\n2. Fill out all fields ; name, website, description, categories, photos.\n3. Confirm the dofollow link is live on the profile.`;
    case 'guest-post':
      return `1. Find the editor/contributor guidelines on each target site.\n2. Pitch 2-3 topic ideas aligned with what they publish.\n3. Once accepted, write the piece with a natural contextual link to our target page.`;
    case 'digital-pr':
      return `1. Create a data-led asset on our side (roundup, original research, surveys).\n2. Pitch journalists at each target publication with a hook.\n3. Track coverage and follow up on picks.`;
    case 'resource-page':
      return `1. Identify the specific resource page on each target domain.\n2. Email the page owner explaining why our page is a valuable addition.\n3. Follow up after 7 days if no response.`;
    case 'local-partnership':
      return `1. Identify local businesses in adjacent verticals (not competitors).\n2. Propose mutual promotion (blog post swap, testimonial exchange, referral partnership).\n3. Agree on specific deliverables + timelines.`;
    case 'local-citation':
      return `1. Submit or claim the listing on each local directory.\n2. Ensure NAP (name, address, phone) matches exactly across all listings.\n3. Add photos, hours, and service categories where possible.`;
    case 'review-submission':
      return `1. Create a profile on each review site.\n2. Request reviews from existing happy clients via email with a direct link.\n3. Respond professionally to every review, positive or negative.`;
    case 'broken-link':
      return `1. Find a broken link on each target page using Check My Links or similar.\n2. Email the page owner pointing out the broken link + suggesting our page as a replacement.\n3. Follow up after 10 days.`;
    case 'mention-pitch':
      return `1. Identify who manages the content on each target page.\n2. Email them with a specific reason we deserve a mention (data, tool, resource).\n3. Propose a specific paragraph or section where our link fits.`;
    case 'community-engagement':
      return `1. Join the target community with a real profile (not a link farm).\n2. Answer questions substantively ; our link goes in the profile/bio, not spammed in comments.\n3. Build reputation over 30+ days, then share our content when relevant.`;
    case 'event-sponsorship':
      return `1. Contact the event organizer.\n2. Propose a specific sponsorship tier that includes a site link.\n3. Confirm the link is dofollow before committing.`;
    case 'lost-link-recovery':
      return `1. Open each prior-linker's current page.\n2. Identify why the link was removed (content change, restructure, etc.).\n3. Email with a specific replacement suggestion that fits the new page.`;
    default:
      return `1. Review the prospects list above.\n2. Outreach per whatever template fits best.`;
  }
}

function eeatBlock(spec) {
  return [
    `**Inputs:**`,
    `- Kind: \`${spec.kind}\``,
    `- Scope: ${spec.scope || 'site-wide'}`,
    `- Details: ${spec.details || '(see rationale)'}`,
    '',
    `**Steps:**`,
    spec.kind === 'author-schema'
      ? `1. Add a Person schema block to each blog post.\n2. Include name, url (bio page), jobTitle, sameAs links.\n3. Ensure Article/BlogPosting schema references the author.`
      : spec.kind === 'author-byline'
      ? `1. Add a visible "By [Author Name]" byline below the H1 of every blog post.\n2. Link the author name to their bio page.\n3. Include a short author bio card at the end of each post.`
      : spec.kind === 'org-sameAs'
      ? `1. Compile the client's canonical social profile URLs.\n2. Add them to Organization schema as a sameAs array.\n3. Verify in Rich Results Test.`
      : spec.kind === 'about-page'
      ? `1. Create an /about page if it doesn't exist.\n2. Include team members with Person schema.\n3. Add founding story, certifications, and locations.`
      : spec.kind === 'trust-markers'
      ? `1. Surface review counts, ratings, certifications, and guarantees on the homepage.\n2. Add AggregateRating schema.\n3. Link to full review pages on Google/Yelp.`
      : `1. Review the details above.\n2. Implement the specific fix described.`,
    '',
    `**Acceptance criteria:**`,
    `- Re-run the pipeline's E-E-A-T audit next month; score should improve.`,
  ];
}

function topicalAuthorityBlock(spec) {
  return [
    `**Inputs:**`,
    `- Kind: \`${spec.kind}\``,
    `- Theme: "${spec.theme}"`,
    spec.suggestedArticles?.length ? `- Suggested articles:\n${spec.suggestedArticles.map((a) => `  - ${a}`).join('\n')}` : '',
    '',
    `**Steps:**`,
    spec.kind === 'new-pillar'
      ? `1. Create a pillar page that comprehensively covers "${spec.theme}".\n2. Link from every existing cluster article TO this pillar.\n3. Add the pillar to main navigation if appropriate.`
      : spec.kind === 'develop-cluster'
      ? `1. Write each suggested article.\n2. Each article links back to the cluster pillar.\n3. Cross-link new articles with each other where relevant.`
      : spec.kind === 'consolidate-cluster'
      ? `1. Group scattered orphan content under a new pillar.\n2. Interlink old articles to reinforce the cluster.\n3. Update navigation if the cluster deserves a top-level category.`
      : `1. Write the anchor piece for the uncovered keyword.\n2. Target the specific query + supporting long-tail variations.\n3. Interlink from related existing content.`,
    '',
    `**Acceptance criteria:**`,
    `- Cluster has 5+ interlinked pages with a clear pillar.`,
    `- Pillar page targets the primary query; cluster pages target specific sub-topics.`,
  ];
}

function llmsTxtBlock(spec) {
  return [
    `**Inputs:**`,
    `- Kind: \`${spec.kind}\` (create or regenerate)`,
    '',
    `**Steps:**`,
    `1. Generate a markdown file at /llms.txt per https://llmstxt.org spec.`,
    `2. Required structure: \`# Site Name\` → \`> Description\` → \`## Section\` with bullet links.`,
    `3. Include: Core Pages, Topic Clusters, Popular Articles.`,
    `4. Deploy to the site root so it's accessible at https://<domain>/llms.txt.`,
    '',
    `**Acceptance criteria:**`,
    `- \`curl https://<domain>/llms.txt\` returns 200.`,
    `- File parses as markdown with H1, blockquote description, ≥1 H2 section, ≥3 bullet links.`,
  ];
}

function answerFormatBlock(spec) {
  return [
    `**Inputs:**`,
    `- URL: ${spec.url}`,
    `- Missing signals: ${(spec.missingSignals || []).join(', ')}`,
    '',
    `**Steps (per missing signal):**`,
    `- \`directAnswerOpener\`: rewrite the first paragraph as a 40-120 word direct answer. No "In today's..." fluff.`,
    `- \`faqBlocks\`: add a Frequently Asked Questions section at the end with 4-6 \`<h3>Q</h3><p>A</p>\` pairs.`,
    `- \`definitionList\`: convert a list of terms into a \`<dl>\` with \`<dt>\` / \`<dd>\`.`,
    `- \`stepsList\`: convert procedural content into \`<ol>\` with \`<li>\` steps.`,
    `- \`comparisonTable\`: add a \`<table>\` with ≥2 columns comparing options.`,
    `- \`questionHeading\`: rewrite the H1 as a question ("What is X?" / "How does X work?").`,
    '',
    `**Acceptance criteria:**`,
    `- Re-run the structured-answer audit; this URL's signal count increases by at least the number of signals we added.`,
  ];
}

function serpFeatureBlock(spec) {
  return [
    `**Inputs:**`,
    `- Kind: \`${spec.kind}\``,
    `- Keyword: "${spec.keyword}"`,
    spec.currentHolders?.length ? `- Currently held by: ${spec.currentHolders.join(', ')}` : '',
    '',
    `**Steps:**`,
    spec.kind === 'ai-citation'
      ? `1. Open Google's AI Overview for the target keyword.\n2. Note which sources are cited + the format they use (discussion, listicle, definition, etc.).\n3. Create or restructure our page to match that format.\n4. Pair with an answer-format task to ensure extractability.`
      : `1. Query Google for the keyword and identify the featured snippet content.\n2. Note its format (paragraph, list, table).\n3. Create a version that's objectively better (more complete, more recent data, cleaner structure).\n4. Publish + request re-indexing.`,
    '',
    `**Acceptance criteria:**`,
    `- Next pipeline's SERP tracking shows us cited for this keyword.`,
  ];
}

function contentCalendarSection(calendar, client) {
  const lines = [
    `## Content Calendar ; ${calendar.length} Articles`,
    '',
    `_Publish roughly evenly across the month. Every article must include a TL;DR opener, FAQ block, and at least one structured element._`,
    '',
  ];
  calendar.forEach((item, i) => {
    lines.push(`### Article ${i + 1} ; Week ${item.week || '?'}: ${item.title}`);
    lines.push('');
    lines.push(`- Target keyword: \`${item.targetKeyword}\``);
    lines.push(`- Format: \`${item.aiFormat}\` (${item.contentType})`);
    if (item.vertical) lines.push(`- Vertical: ${item.vertical}`);
    lines.push(`- Source signal: ${item.source}`);
    lines.push(`- Rationale: ${item.rationale}`);
    lines.push('');
  });
  return lines.join('\n');
}

function closingSection(client) {
  return `## How to Report Back

When you're done with this batch, update the client on:
1. Tasks completed with live URLs where applicable
2. Tasks skipped + why
3. Anything that needs follow-up next month

The next monthly pipeline will re-audit the site and measure the impact of this work. Decay recovery and ranking improvements will show up in next month's report automatically.

---

_Generated by the SEO System for ${client.name}. For the full raw audit data, see \`data/${client.id}/<month>/\` in the seo-system repo._`;
}
