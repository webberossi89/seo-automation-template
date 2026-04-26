/**
 * lib/analysis.js
 * Claude AI analysis layer.
 * Synthesizes GSC + Ahrefs + crawl data into:
 *   - Executive summary
 *   - Retrospective narrative (if prior tasks exist)
 *   - Prioritized task list (JSON)
 *   - Content calendar (JSON)
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { daysBetween } from './utils.js';
import { askClaude, getUsage, formatUsage } from './claude.js';
import { formatBacklinkIntelForPrompt } from './backlinks.js';
import { detectContentDecay, detectCannibalization, formatContentInsightsForPrompt } from './content-analysis.js';
import { formatInternalLinkingForPrompt } from './internal-linking.js';
import { formatPageSpeedForPrompt } from './page-speed.js';
import { formatEEATForPrompt } from './eeat-audit.js';
import { analyzeTopicalAuthority, formatTopicalAuthorityForPrompt } from './topical-authority.js';
import { formatLlmsTxtForPrompt } from './llms-txt.js';
import { formatStructuredAnswersForPrompt } from './structured-answers.js';
import { formatSerpFeaturesForPrompt } from './serp-features.js';
import { gapsToTasks } from './serp-intel.js';
dotenv.config({ override: true });

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Thin wrapper around askClaude so the existing analyzeAll() prompt blocks
// can pass a label for cost tracking without other changes.
async function ask(prompt, maxTokens = 4096, label = 'analysis') {
  return askClaude(prompt, { maxTokens, label });
}

function buildGSCSummary(gscData) {
  const cur = gscData.current.summary;
  const prev = gscData.previous.summary;
  const curDays = daysBetween(gscData.ranges.current.startDate, gscData.ranges.current.endDate);
  const prevDays = daysBetween(gscData.ranges.previous.startDate, gscData.ranges.previous.endDate);
  return `
GSC ; Reporting period (${gscData.ranges.current.startDate} → ${gscData.ranges.current.endDate}, ${curDays} days):
  Clicks: ${cur.clicks} | Impressions: ${cur.impressions} | CTR: ${(cur.ctr * 100).toFixed(2)}% | Avg Position: ${cur.position?.toFixed(1)}

GSC ; Prior period (${gscData.ranges.previous.startDate} → ${gscData.ranges.previous.endDate}, ${prevDays} days):
  Clicks: ${prev.clicks} | Impressions: ${prev.impressions} | CTR: ${(prev.ctr * 100).toFixed(2)}% | Avg Position: ${prev.position?.toFixed(1)}

Top 10 queries by clicks:
${gscData.current.topQueries.slice(0, 10).map((q, i) => `  ${i + 1}. "${q.keys?.[0]}" ; ${q.clicks} clicks, ${q.impressions} impressions, pos ${q.position?.toFixed(1)}`).join('\n')}

Quick win opportunities (positions 5–20, 50+ impressions):
${gscData.quickWins.slice(0, 8).map((q) => `  "${q.keys?.[0]}" ; pos ${q.position?.toFixed(1)}, ${q.impressions} impressions`).join('\n') || '  None identified'}

Top pages by impressions (use these URLs for meta update tasks):
${(gscData.current.topPages || []).slice(0, 8).filter((p) => p.position >= 5 && p.position <= 30).map((p) => `  ${p.keys?.[0]} ; pos ${p.position?.toFixed(1)}, ${p.impressions} impressions, CTR ${((p.ctr || 0) * 100).toFixed(1)}%`).join('\n') || '  None'}`;
}

function buildAhrefsSummary(ahrefsData) {
  return `
Domain Rating: ${ahrefsData.domainRating ?? 'N/A'} | Referring Domains: ${ahrefsData.referringDomains ?? 'N/A'} | Est. Organic Traffic: ${ahrefsData.organicTraffic ?? 'N/A'}

Top 5 organic keywords:
${ahrefsData.organicKeywords.slice(0, 5).map((k) => `  "${k.keyword}" ; vol ${k.volume}, pos ${k.position}, KD ${k.keyword_difficulty}`).join('\n') || '  No data'}

Keyword gaps (competitors rank, you don't):
${ahrefsData.keywordGaps.slice(0, 8).map((k) => `  "${k.keyword}" ; vol ${k.volume}, KD ${k.keyword_difficulty}`).join('\n') || '  No competitors configured or no gaps found'}`;
}

function buildCrawlSummary(crawlData) {
  const sa = crawlData.schemaAudit;
  const contentSignalLine = sa?.contentSignals
    ? `  Content signals: ${Object.entries(sa.contentSignals).filter(([, v]) => v).map(([k]) => k).join(', ') || 'none detected'}`
    : '';
  const relevantContentLine = sa?.relevantMissingContentSchemas?.length
    ? `  Content-conditional schemas missing despite matching content: ${sa.relevantMissingContentSchemas.map((s) => s.type).join(', ')}`
    : '';
  const schemaSection = sa ? `
Schema / Structured Data (AI Visibility):
  Schema score: ${sa.schemaScore}/100 (scored over relevant types only)
  Types found: ${sa.typesFound.length > 0 ? sa.typesFound.join(', ') : 'None'}
  FAQPage schema: ${sa.hasFAQSchema ? 'Present ✓' : 'MISSING ; high priority for AI Overviews'}
  Brand entity (Org/LocalBusiness): ${sa.hasBrandEntity ? 'Present ✓' : 'MISSING ; required for AI brand recognition'}
  SpeakableSpecification: ${sa.hasSpeakableSchema ? 'Present ✓' : 'Missing ; voice search + AI Overview signal'}
  BreadcrumbList: ${sa.hasBreadcrumbSchema ? 'Present ✓' : 'Missing ; navigation clarity'}
  Author/Person schema: ${sa.hasAuthorSchema ? 'Present ✓' : 'Missing'}
  Review schema: ${sa.hasReviewSchema ? 'Present ✓' : 'Missing'}
${contentSignalLine}
${relevantContentLine}
  Missing critical schemas: ${sa.missingCritical.length > 0 ? sa.missingCritical.map((s) => s.type).join(', ') : 'None'}
  Missing high-priority schemas: ${sa.missingHigh.length > 0 ? sa.missingHigh.map((s) => s.type).join(', ') : 'None'}
  Missing medium-priority schemas: ${sa.missingMedium?.length > 0 ? sa.missingMedium.map((s) => s.type).join(', ') : 'None'}
  Pages without any schema: ${sa.pagesWithoutSchema.length}` : '';

  const ta = crawlData.technicalAudit;
  const technicalSection = ta ? `
Deep Technical Audit (sitemap-walking, ${ta.pagesAudited} pages):
  Total issues: ${ta.summary.totalIssues} (${ta.summary.errorCount} errors, ${ta.summary.warningCount} warnings, ${ta.summary.noticeCount} notices)
  Sitemap URL: ${ta.sitemapUrl || 'not found'}
  Sitemap URLs: ${ta.sitemapUrlCount}
  Redirects in sitemap: ${ta.sitemapRedirectCount}${ta.sitemapRedirectCount > 0 ? ' ← SITEMAP NEEDS FIXING' : ''}
  Issues by kind:
${ta.topIssues.map((i) => `    - ${i.kind}: ${i.count}`).join('\n') || '    (none detected)'}
${ta.redirectsInSitemap?.length ? `  Sample sitemap redirects (first 5):\n${ta.redirectsInSitemap.slice(0, 5).map((r) => `    ${r.from} → ${r.to}`).join('\n')}` : ''}` : '';

  return `
Technical Audit:
  Total pages crawled: ${crawlData.crawlSummary.crawledPages}/${crawlData.crawlSummary.totalPages}
  Broken links (4xx/5xx): ${crawlData.crawlSummary.brokenCount}
  Pages missing meta title/description: ${crawlData.crawlSummary.missingMetaCount}
  Redirect chains (2+ hops): ${crawlData.crawlSummary.redirectChainCount}
  Thin content pages (<300 words): ${crawlData.crawlSummary.thinContentCount}
${technicalSection}${schemaSection}`;
}

function buildContentSummary(contentData) {
  if (!contentData?.pages?.length) return '';
  const lines = contentData.pages
    .filter((p) => !p.error)
    .map((p) => {
      const h2s = p.h2s?.length ? `\n    H2s: ${p.h2s.join(' | ')}` : '';
      return `  Page: ${p.url}
    Title: ${p.title || '(none)'}
    Meta description: ${p.metaDescription || '(none)'}
    H1: ${p.h1 || '(none)'}${h2s}
    Content excerpt: ${p.bodyText || '(none)'}`;
    });
  return `\nSite content (scraped this month):\n${lines.join('\n\n')}`;
}

/**
 * Analyze all data and generate the full analysis object.
 *
 * @param {object} clientConfig
 * @param {object} gscData - from pullGSCData()
 * @param {object} ahrefsData - from pullAhrefsData()
 * @param {object} crawlData - from runTechnicalCrawl()
 * @param {object} priorTasks - { monthLabel, tasks } from getPriorMonthTasks()
 * @param {object} contentData - from fetch-content script (optional)
 * @returns {object} { executiveSummary, retrospectiveNarrative, taskList, contentCalendar }
 */
export async function analyzeAll(clientConfig, gscData, ahrefsData, crawlData, priorTasks, contentData = null, backlinkIntel = null, serpFeaturesData = null, serpIntel = null) {
  const currentYear = new Date().getFullYear();
  const hasPriorTasks = priorTasks?.tasks?.length > 0;
  const gscSummary = buildGSCSummary(gscData);
  const ahrefsSummary = buildAhrefsSummary(ahrefsData);

  // Collect existing article titles so Claude doesn't propose duplicates in
  // either the task list or the content calendar. Sources (deduped by slug):
  //   1. implement.json content entries (status: created | scheduled | draft)
  //   2. data/<client>/<month>/content-schedule.json posts (any status ;
  //      published, pending, pending_review all count as "already scheduled")
  //   3. schedules/<client>-<month>.json (committed version of #2)
  //   4. Live blog post directories in the Next.js repo (via filesystem scan
  //      for local runs ; GitHub API scan is handled later at implement time).
  const existingTitlesBySlug = new Map();
  const norm = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const dataRoot = path.join(__dirname, '..', 'data', clientConfig.id);
  const schedulesRoot = path.join(__dirname, '..', 'schedules');

  const addArticle = (title, slugHint) => {
    const key = slugHint ? norm(slugHint) : norm(title);
    if (!key || existingTitlesBySlug.has(key)) return;
    existingTitlesBySlug.set(key, title);
  };

  if (fs.existsSync(dataRoot)) {
    for (const month of fs.readdirSync(dataRoot).filter((d) => /^\d{4}-\d{2}$/.test(d))) {
      // implement.json
      const implPath = path.join(dataRoot, month, 'implement.json');
      if (fs.existsSync(implPath)) {
        try {
          const impl = JSON.parse(fs.readFileSync(implPath, 'utf8'));
          for (const c of impl.content || []) {
            const status = c.status;
            if (['created', 'draft', 'scheduled'].includes(status) && (c.h1 || c.title)) {
              addArticle(c.h1 || c.title, c.slug);
            }
          }
        } catch {}
      }
      // data/<month>/content-schedule.json
      const volSchedulePath = path.join(dataRoot, month, 'content-schedule.json');
      if (fs.existsSync(volSchedulePath)) {
        try {
          const sched = JSON.parse(fs.readFileSync(volSchedulePath, 'utf8'));
          for (const p of sched.posts || []) {
            if (p.title || p.slug) addArticle(p.title || p.slug, p.slug);
          }
        } catch {}
      }
    }
  }
  // schedules/<client>-<month>.json (committed source)
  if (fs.existsSync(schedulesRoot)) {
    for (const file of fs.readdirSync(schedulesRoot)) {
      if (!file.startsWith(`${clientConfig.id}-`) || !file.endsWith('.json')) continue;
      try {
        const sched = JSON.parse(fs.readFileSync(path.join(schedulesRoot, file), 'utf8'));
        for (const p of sched.posts || []) {
          if (p.title || p.slug) addArticle(p.title || p.slug, p.slug);
        }
      } catch {}
    }
  }

  const existingArticles = [...existingTitlesBySlug.values()];
  const crawlSummary = buildCrawlSummary(crawlData);
  const backlinkSummary = formatBacklinkIntelForPrompt(backlinkIntel);
  const decaying = detectContentDecay(gscData);
  const cannibals = detectCannibalization(gscData);
  const contentInsights = formatContentInsightsForPrompt({ decaying, cannibals });
  const internalLinkingSummary = formatInternalLinkingForPrompt(crawlData?.internalLinking);
  const pageSpeedSummary = formatPageSpeedForPrompt(crawlData?.pageSpeed);
  const eeatSummary = formatEEATForPrompt(crawlData?.eeat);

  // Topical authority scaffold ; feed the clustering prompt with page titles
  // we already have in gscData.topPages + the content sample. Paths from the
  // schema audit give us extra coverage.
  const pagesForClustering = [
    ...(gscData?.current?.topPages || []).map((p) => ({
      url: p.keys?.[0],
      // title is unknown from GSC topPages; fall back to using the slug
      title: '',
    })),
    ...((crawlData?.schemaAudit?.pageBreakdown || []).map((p) => ({ url: p.url, title: '' }))),
    ...((contentData?.pages || []).map((p) => ({ url: p.url, title: p.title || '' }))),
  ];
  const topicalAuthority = analyzeTopicalAuthority({
    clientConfig,
    pages: pagesForClustering,
    keywordGaps: ahrefsData.keywordGaps,
  });
  const topicalAuthoritySummary = formatTopicalAuthorityForPrompt(topicalAuthority);
  const llmsTxtSummary = formatLlmsTxtForPrompt(crawlData?.llmsTxt);
  const structuredAnswersSummary = formatStructuredAnswersForPrompt(crawlData?.structuredAnswers);
  const serpFeaturesSummary = formatSerpFeaturesForPrompt(serpFeaturesData);
  const contentSummary = buildContentSummary(contentData);

  const priorTasksText = hasPriorTasks
    ? `Last month's committed tasks (${priorTasks.monthLabel}):\n${priorTasks.tasks.map((t) => `  [${t.status.toUpperCase()}] ${t.task}`).join('\n')}`
    : 'No prior month tasks found (first report).';

  const businessContext = clientConfig.businessDescription
    ? `About this business: ${clientConfig.businessDescription}`
    : '';

  const targetKeywordsText = clientConfig.targetKeywords?.length
    ? `Target keywords (provided by client ; always factor these in):\n${clientConfig.targetKeywords.map((k) => `  - ${k}`).join('\n')}`
    : '';

  // Build AI visibility context from schema audit
  const sa = crawlData.schemaAudit;
  const aiVisibilityContext = sa ? `
Schema audit results for ${clientConfig.domain}:
  Schema score: ${sa.schemaScore}/100
  Schema types present: ${sa.typesFound.length > 0 ? sa.typesFound.join(', ') : 'None ; zero structured data found'}
  FAQPage schema: ${sa.hasFAQSchema ? 'Present' : 'MISSING'}
  Organization/LocalBusiness schema: ${sa.hasBrandEntity ? 'Present' : 'MISSING'}
  Author/Person schema: ${sa.hasAuthorSchema ? 'Present' : 'MISSING'}
  Review/Rating schema: ${sa.hasReviewSchema ? 'Present' : 'MISSING'}
  Pages without any schema: ${sa.pagesWithoutSchema.length} of ${sa.pagesChecked} checked
  Missing critical schemas: ${sa.missingCritical.map((s) => `${s.type} (${s.reason})`).join('; ') || 'None'}
  Missing high-priority schemas: ${sa.missingHigh.map((s) => `${s.type} (${s.reason})`).join('; ') || 'None'}` : '';

  // Build competitor/coverage context for new narrative sections
  const competitorComparisonText = ahrefsData.competitorComparison?.length
    ? `Competitor position comparison (keyword | our position | competitor positions):\n${ahrefsData.competitorComparison.slice(0, 15).map((r) => `  "${r.keyword}" ; Us: ${r.ourPosition ?? ';'} | ${r.competitors.map((c) => `${c.domain}: ${c.position ?? ';'}`).join(', ')}`).join('\n')}`
    : 'No competitor position comparison data available (may be a new domain).';

  const competitorDRsText = ahrefsData.competitorDRs?.length
    ? `Domain Rating comparison:\n  Us: DR ${ahrefsData.domainRating ?? 'N/A'}\n${ahrefsData.competitorDRs.map((c) => `  ${c.domain}: DR ${c.dr ?? 'N/A'}`).join('\n')}`
    : '';

  const competitorsListText = clientConfig.competitors?.length
    ? `Competitors: ${clientConfig.competitors.join(', ')}`
    : 'No competitors configured.';

  const coverageGapContext = (() => {
    const targetKws = (clientConfig.targetKeywords || []).map((k) => k.toLowerCase());
    const rankedKws = new Set(
      (gscData.current.topQueries || []).map((q) => (q.keys?.[0] || '').toLowerCase()),
    );
    const unranked = targetKws.filter((k) => !rankedKws.has(k));
    const poorlyRanked = (gscData.current.topQueries || [])
      .filter((q) => targetKws.includes((q.keys?.[0] || '').toLowerCase()) && q.position > 50)
      .map((q) => `"${q.keys?.[0]}" (pos ${q.position?.toFixed(1)})`);
    return `Target keywords not ranking or ranking >50:\n  Not found in GSC: ${unranked.length > 0 ? unranked.map((k) => `"${k}"`).join(', ') : 'None'}\n  Ranking >50: ${poorlyRanked.length > 0 ? poorlyRanked.join(', ') : 'None'}`;
  })();

  // Run all Claude calls in parallel
  const [executiveSummary, retrospectiveNarrative, taskListRaw, contentCalRaw, aiVisibilityNarrative, performanceHighlights, coverageGapNarrative, competitorNarrative, backlinkNarrative] = await Promise.all([
    // 1. Executive summary
    ask(`You are an SEO analyst writing a client-facing monthly report for ${clientConfig.name} (${clientConfig.domain}).

${businessContext}

Data:
${gscSummary}
${ahrefsSummary}
${crawlSummary}
${contentSummary}

Write a 2–3 paragraph executive summary. Lead with the most important finding. Include specific numbers. Mention wins AND areas needing work. Write for a business owner who is not an SEO expert ; no jargon, no bullet points, full paragraphs only. Do NOT include any headings, titles, markdown formatting, or labels ; output only the paragraph text itself.`),

    // 2. Retrospective narrative (only if prior tasks)
    hasPriorTasks
      ? ask(`You are writing the retrospective section of an SEO report for ${clientConfig.name}.

${businessContext}

${priorTasksText}

${gscSummary}

Write 2 paragraphs:
1. Summarize what was and wasn't accomplished. Be honest and specific.
2. Connect task completion to measurable metric changes.

Be factual. Don't apologize for incomplete tasks ; just note them. Full paragraphs, no bullet points. Do NOT include any headings, titles, markdown formatting, or labels ; output only the paragraph text itself.`)
      : Promise.resolve(null),

    // 3. Prioritized task list
    ask(`You are building a prioritized SEO task list for ${clientConfig.name} for the coming month.

${businessContext}

${targetKeywordsText}

Data:
${gscSummary}
${ahrefsSummary}
${crawlSummary}
${eeatSummary}
${pageSpeedSummary}
${internalLinkingSummary}
${topicalAuthoritySummary}
${llmsTxtSummary}
${structuredAnswersSummary}
${serpFeaturesSummary}
${backlinkSummary}
${contentInsights}
${contentSummary}
${priorTasksText}

Generate 8–12 tasks. Return ONLY valid JSON ; no markdown, no explanation:
[
  {
    "task": "Short imperative task description",
    "rationale": "1-2 sentences: why this task, what it will achieve, what data supports it",
    "priority": "high|medium|low",
    "implementable": true,
    "implementSpec": { ... }
  }
]

TITLE RULES (applies to every task.task and implementSpec.title):
Do NOT use "Complete Guide", "Ultimate Guide", "The Complete Guide to...", "Everything You Need to Know About...", "A Complete Breakdown", or any generic AI template-style title pattern ; they sound like AI-generated content and are explicitly banned. Write titles that sound like a real person explaining something specific, with concrete nouns, numbers, or a clear question format.

${existingArticles.length ? `EXISTING ARTICLES (already published or scheduled ; do NOT propose any new content task that overlaps with these topics; if a keyword is already covered by one of these, skip it or propose a different angle):
${existingArticles.map((t) => `  - "${t}"`).join('\n')}
` : ''}
IMPLEMENTABLE TASKS ; set "implementable": true and always include "implementSpec" for:
1. Blog post / content generation → implementSpec:
   { "action": "content", "title": "Full article title", "targetKeyword": "primary keyword", "contentType": "blog post|service page|FAQ page|how-to guide|comparison post|listicle|data roundup", "aiFormat": "standard|faq|how-to|comparison|what-is|listicle|data-roundup", "source": "target keyword|competitor gap|quick win|ranking reinforcement|ai visibility", "week": 1 }
   ; Use weeks 1–4. Spread content tasks across weeks evenly. Aim for ${clientConfig.contentCalendarArticles || 4} content tasks total.
   ; At LEAST 55% should use faq/how-to/comparison/what-is/listicle/data-roundup aiFormat ; these are AI-Overview-extractable formats. Running under 55% leaves AI citations on the table.
   ; 'standard' (narrative longform) is still valid for E-E-A-T / authority building, but cap at 40% of the calendar.
   ; For FAQ-format content, note it enables FAQPage schema.
   ; EVERY content task (regardless of aiFormat) MUST include in its implementSpec: requiredSections: ["tldr-opener","faq-block"]. These are site-wide non-negotiables the content writer will enforce.

2. Meta title/description update → implementSpec:
   { "action": "meta", "url": "https://domain.com/page-path", "pageName": "Page Name" }
   ; Only use this for pages that appear in "Top pages by impressions" above (real URLs from GSC).
   ; Include only if a page has poor CTR or a clear meta improvement opportunity.

3. Schema injection → implementSpec:
   { "action": "schema", "schemaType": "FAQPage|Organization|LocalBusiness|WebSite|BreadcrumbList|SpeakableSpecification|VideoObject|Event|CollectionPage|JobPosting|NewsArticle", "targetUrl": "https://...", "reason": "why this type on this page" }
   ; Use for schemas listed as missing in the crawl data above.
   ; FAQPage, Organization, WebSite are always high priority if missing (universal).
   ; Content-conditional types (VideoObject, Event, JobPosting, NewsArticle, CollectionPage) ; ONLY emit when the schema audit's "Content signals" shows the corresponding signal is TRUE. Never invent a need when the content doesn't exist.
   ; SpeakableSpecification: universal now (voice search + AI Overviews). Target homepage or top content pages.
   ; BreadcrumbList: if missing, one site-wide task covering content sections.

4. Link building → implementSpec:
   { "action": "link-building", "strategy": "directory-submit|guest-post|digital-pr|resource-page|local-partnership|local-citation|review-submission|broken-link|mention-pitch|community-engagement|lost-link-recovery", "targets": [{ "domain": "...", "dr": 0, "sourceUrl": "https://...", "anchor": "...", "ourTargetPage": "/path", "rationale": "..." }], "goalLinksThisMonth": 3 }
   ; Use ONLY when Backlink Intelligence section above provides prospect data.
   ; Strategy should match the "recommended strategy" already attached to each prospect in the top-prospects list. Don't invent a different strategy ; the system has classified each prospect by link-pattern already.
   ; One task can bundle 3-8 prospects of the SAME strategy. Multiple link-building tasks per month are fine when strategies differ (e.g. one directory-submit task + one guest-post task + one broken-link task).
   ; For each target, carry forward from the prospect data: \`sourceUrl\` (the exemplar link's source page), \`anchor\` (anchor text they used), \`ourTargetPage\` (the recommendedTargetPage the system picked ; which of OUR pages should receive this link).
   ; For strategy "lost-link-recovery": use domains from the Lost referring domains section. No sourceUrl/anchor available.
   ; Rationale should be specific to the prospect, not generic. Reference the exemplar link + anchor + topical relevance.
   ; Goal: 3-5 links/month in first 6 months (DR < 20); 1-2/month once DR > 20.
   ; If Domain Rating = 0 and referring domains < 5, the HIGHEST priority task every month must be a link-building task. No content task can outrank it.

5. Content refresh (decay recovery) → implementSpec:
   { "action": "refresh", "url": "https://domain.com/path", "decaySignal": { "impressionDropPct": 42, "priorImpressions": 800 }, "refreshApproach": "add-sections|update-data|modernize-examples|expand-coverage" }
   ; Use for pages flagged in the "Decaying pages" list above.
   ; Prioritize pages with prior impressions >= 500 and drop >= 30% ; those move the most traffic when recovered.
   ; refreshApproach should reflect WHY the page is decaying (stale data, thin coverage, or outdated examples).
   ; Mark implementable: true. The existing refresh phase in 10-implement.js handles execution.

6. Query consolidation (cannibalization fix) → implementSpec:
   { "action": "consolidate", "query": "the cannibalized query", "pages": ["url1", "url2"], "canonicalPage": "url1", "approach": "merge|differentiate|redirect", "rationale": "..." }
   ; Use ONLY when "Cannibalized queries" are present above.
   ; For "merge" approach: content from non-canonical pages folds into the canonical; non-canonical pages 301 to canonical.
   ; For "differentiate" approach: rewrite non-canonical pages to target different query intent (long-tail, different stage of buyer journey).
   ; For "redirect" approach: the non-canonical page has thin content or low intent ; just 301 it without migrating content.
   ; Mark implementable: false for now (manual work ; requires writing decisions). Flag as high priority when total split impressions > 500/month.

7. Internal linking → implementSpec:
   { "action": "internal-linking", "orphanPath": "/about", "suggestedSources": ["/services", "/blog/hub-post"], "rationale": "Orphan page has zero contextual inbound links; add mentions from these related pages." }
   ; Use ONLY when the Internal Linking Graph above shows orphan or thinly-linked pages.
   ; Pick suggestedSources from the "hub pages" list above ; pages that ALREADY have high inbound authority.
   ; Mark implementable: false for now (requires judgment on where contextual links fit naturally in copy).
   ; High priority when a decaying page or a page with target-keyword relevance is orphaned.

8. Performance / Core Web Vitals → implementSpec:
   { "action": "performance", "url": "https://www.domain.com/slow-page", "metric": "LCP|INP|CLS", "currentValue": 4200, "targetValue": 2500, "topOpportunities": ["Eliminate render-blocking resources", "Properly size images"] }
   ; Use ONLY when the Core Web Vitals section above shows pages in poor status.
   ; One task per URL with the worst metric; include 2-3 specific opportunities from PSI.
   ; Mark implementable: false (performance fixes need developer judgment ; image optimization, code splitting, font loading tweaks, etc.).
   ; HIGH priority when field data shows poor mobile CWV on a top-traffic page (these are ranking factors Google measures directly).

9. E-E-A-T enhancement → implementSpec:
   { "action": "eeat", "kind": "author-schema|author-byline|org-sameAs|about-page|trust-markers|review-schema", "scope": "site-wide|page", "details": "specific recommendation with exact values or URLs" }
   ; Use when the E-E-A-T section above reports issues. One task per distinct issue.
   ; kind:"author-schema" when sample articles lack author schema. details should specify: "Add Person schema to all blog posts with name, url (link to author bio), jobTitle. Example: \\"author\\": { \\"@type\\": \\"Person\\", \\"name\\": \\"Author Name\\", \\"url\\": \\"https://www.domain.com/about\\" }"
   ; kind:"author-byline" when articles missing visible bylines.
   ; kind:"org-sameAs" when Organization schema has no sameAs array. details should list specific social URLs to add.
   ; kind:"about-page" when no /about page found.
   ; kind:"trust-markers" when homepage lacks review/rating/certification signals.
   ; kind:"review-schema" when no AggregateRating / Review schema detected.
   ; Mark implementable: true for author-schema and org-sameAs (future auto-fixer can codemod). Mark implementable: false for about-page creation, trust-markers (copywriting decisions), review-schema (needs real data).
   ; HIGH priority when E-E-A-T score < 50. MEDIUM when 50-75. LOW when 75+.

10. Topical authority → implementSpec:
    { "action": "topical-authority", "kind": "new-pillar|develop-cluster|consolidate-cluster|fill-keyword-gap", "theme": "the cluster theme", "rationale": "..." , "suggestedArticles": ["title 1","title 2","title 3"] }
    ; Use when the Topical Authority Scaffold shows weak clusters, missing pillars, uncovered target keywords, or competitor topic gaps.
    ; kind:"new-pillar" ; create a pillar/hub page (non-blog) when a cluster has 3+ blog posts but no central service/topic page.
    ; kind:"develop-cluster" ; when a weak cluster (< 5 pages) matches a target keyword or competitor gap, plan 2-3 supporting blog posts.
    ; kind:"consolidate-cluster" ; when 2+ orphan pages share a theme, merge or connect them into a named cluster.
    ; kind:"fill-keyword-gap" ; when "Target keywords with NO matching content" lists a keyword or "Competitor topic gaps" lists a theme with significant volume (>500), plan an anchor piece.
    ; Mark implementable: false (content + IA decisions, not purely mechanical).
    ; HIGH priority for fill-keyword-gap on target keywords. MEDIUM for develop-cluster and new-pillar. LOW for consolidate-cluster.

11. llms.txt (AI crawler curation file) → implementSpec:
    { "action": "llms-txt", "kind": "create|regenerate", "rationale": "..." }
    ; Use when llms.txt section above reports MISSING or validation issues.
    ; kind:"create" when the file doesn't exist. kind:"regenerate" when present but invalid.
    ; Mark implementable: true. scripts/10-implement.js auto-generates and PRs the file (it's derived from sitemap + topical authority + GSC top pages ; no copywriting).
    ; MEDIUM priority ; missing llms.txt is an emerging GEO gap but not as impactful as Organization schema or E-E-A-T.

12. Structured answer formatting (AI Overview extractability) → implementSpec:
    { "action": "answer-format", "url": "https://...", "missingSignals": ["directAnswerOpener","faqBlocks"], "rationale": "..." }
    ; Use when Structured Answer Formatting section above flags pages with weak/poor grades.
    ; Emit ONE task per page in "Worst-performing pages" list. Don't batch.
    ; missingSignals should name specific signals from the page's audit (directAnswerOpener, faqBlocks, definitionList, stepsList, comparisonTable, questionHeading).
    ; Mark implementable: false (requires copywriting + IA decisions, not pure codemod).
    ; HIGH priority on decaying pages or pages targeting high-volume competitor-gap keywords.
    ; MEDIUM priority on average.

13. AI Overview citation / SERP feature → implementSpec:
    { "action": "serp-feature", "kind": "ai-citation|featured-snippet", "keyword": "target keyword", "currentHolders": ["domain1","domain2"], "rationale": "..." }
    ; Use when SERP Feature Tracking shows AI Overview present but client not cited, OR a featured snippet held by a competitor.
    ; kind:"ai-citation" for missed AI Overview citations. Strategy: create or restructure an answer-format page matching the cited sources' formatting (pair with answer-format task).
    ; kind:"featured-snippet" for featured snippets held by competitors. Strategy: identify the snippet format (paragraph, list, table), write a better version, publish.
    ; Mark implementable: false (requires content + formatting decisions).
    ; HIGH priority when keyword volume > 1000. MEDIUM otherwise.

14. Technical hygiene fix → implementSpec:
   { "action": "technical", "issueKind": "sitemap_canonical|title_too_long|meta_desc_too_long|meta_desc_missing|og_incomplete|schema_invalid", "scope": "site-wide|page", "url": "https://..." }
   ; Use for issues surfaced by the "Deep Technical Audit" section above.
   ; If "Redirects in sitemap" > 10, emit a site-wide sitemap_canonical task. HIGH priority.
   ; If title_too_long count > 5, emit a site-wide title_too_long task. Medium priority.
   ; If og_incomplete count > 5, emit a site-wide og_incomplete task. Medium priority.
   ; If meta_desc_too_long count > 5, emit a site-wide meta_desc_too_long task. Medium priority.
   ; If schema_invalid > 0, emit a HIGH priority schema_invalid task (not auto-fixed ; needs human review).
   ; action:"technical" tasks are auto-fixed by scripts/10-implement.js via PR. Mark implementable: true.

NON-IMPLEMENTABLE tasks ; set "implementable": false and omit "implementSpec" for:
; New service/landing pages (require design decisions)
; GBP setup or optimisation
; Competitor tracking setup
; Any task requiring client input or design work

Note: Link building is now implementable ; use action:"link-building" rather than marking it non-implementable.

Prioritize in this order:
1. Link building when DR < 10 or referring domains < 10 ; no other lever matters until a baseline authority exists.
2. Content decay recovery when decaying pages have prior impressions >= 500 ; recovering existing traffic is cheaper than winning new rankings.
3. Query consolidation when cannibalized queries have >= 500 split impressions/month ; unlocking capped rankings.
4. Technical hygiene fixes where the Deep Technical Audit shows high issue counts ; these silently kill everything downstream.
5. Topical authority: fill-keyword-gap when an uncovered target keyword has >= 500 volume OR competitor topic gaps have >= 500 total volume.
6. Schema gaps that impact AI visibility.
7. E-E-A-T gaps when score < 50.
8. Topical authority: new-pillar / develop-cluster for weak clusters.
9. Internal linking fixes for orphan pages.
10. Quick wins (positions 5–20).
Always generate at least one technical hygiene task if the audit reports any issues. Always generate at least one link-building task when Backlink Intelligence data is provided. Always generate a refresh task for each decaying page with >=30% drop and >=500 prior impressions. Always generate at least one topical-authority task when there are uncovered target keywords or competitor topic gaps with >=500 volume. Name actual pages, keywords, or prospect domains where relevant.`, 8192),

    // 4. Content calendar
    (() => {
      const totalArticles = clientConfig.contentCalendarArticles || 8;
      const articlesPerWeek = Math.ceil(totalArticles / 4);
      const missingFAQ = sa && !sa.hasFAQSchema;
      const missingBrand = sa && !sa.hasBrandEntity;
      const aiGapNote = (missingFAQ || missingBrand)
        ? `\n6. AI VISIBILITY GAPS (schema missing ; these content formats directly enable the missing structured data):
${missingFAQ ? `   - FAQPage schema is missing: include at least 1 FAQ-format article this month. Title it as "Frequently Asked Questions about [topic]" or "X Questions About [service]". This content gets marked up with FAQPage schema and feeds Google AI Overviews directly.` : ''}
${missingBrand ? `   - Organization schema is missing: a clear "About Us" or brand overview page with specific services, location, and founding story helps AI tools identify the brand entity.` : ''}`
        : '';

      // Build vertical diversification context
      const verticals = clientConfig.contentVerticals;
      const verticalContext = verticals ? `
5. INDUSTRY VERTICAL DIVERSIFICATION (MANDATORY):
Content MUST be spread across multiple home service industries each month. Do NOT focus all articles on one vertical.

   TIER 1 ; ${verticals.tier1.label} (${verticals.tier1.allocation} of articles):
   ${verticals.tier1.industries.join(', ')}
   These are the core verticals ; allocate roughly ${verticals.tier1.allocation} of the ${totalArticles} articles here.

   TIER 2 ; ${verticals.tier2.label} (${verticals.tier2.allocation} of articles):
   ${verticals.tier2.industries.join(', ')}
   Growth opportunity verticals ; allocate roughly ${verticals.tier2.allocation} of articles here.

   TIER 3 ; ${verticals.tier3.label} (${verticals.tier3.allocation} of articles):
   ${verticals.tier3.industries.join(', ')}
   Emerging/long-tail verticals ; allocate roughly ${verticals.tier3.allocation} of articles here. Pick 1-2 different tier 3 industries each month to build coverage over time.

   RULES:
   - Never put more than 2 articles on the same industry in a single month
   - Each month should cover at least 3 different industries
   - Rotate tier 2 and tier 3 industries month-to-month for broad coverage
   - Include the industry vertical in the "vertical" field of each content item
   - Adapt the article topic to the specific industry (e.g. "Google Ads for Plumbers" not just "Google Ads for Contractors")
` : '';

      return ask(`You are building a 4-week content calendar for ${clientConfig.name} (${clientConfig.domain}).
The current year is ${currentYear}. When referencing years in article titles or content, always use ${currentYear} ; never use prior years.
Plan ${totalArticles} articles total ; ${articlesPerWeek} per week across weeks 1, 2, 3, and 4.

${businessContext}

IMPORTANT ; AI & LLM VISIBILITY CONTEXT:
AI tools like ChatGPT, Google AI Overviews, and Perplexity prioritise content that is:
- Written in a direct question-and-answer format ("What is X?", "How does X work?", "How much does X cost?")
- Structured as FAQ pages, How-To guides, comparison posts, listicles, or data roundups
- Targeting the exact questions people ask AI tools ; not just traditional SEO keywords

CONTENT FORMAT MIX (mandatory):
- At LEAST 55% of articles MUST use AI-extractable formats: faq, how-to, comparison, what-is, listicle, or data-roundup.
- Cap 'standard' (narrative longform) at 40% ; it still matters for E-E-A-T and link-earning, but don't lean on it.
- Listicles are valuable but don't go over 25% of the calendar ; Google has devalued thin listicle spam since the 2023 Helpful Content updates. Mix listicles with genuinely useful structure (data, comparisons, real insights).
- Data roundups (compiled stats, benchmarks, industry numbers with citations) earn backlinks + AI citations disproportionately ; aim for at least 1 per month.

Content should be chosen from a mix of these sources, in priority order:
1. TARGET KEYWORDS (client-provided ; always cover any that have no content yet):
${clientConfig.targetKeywords?.length ? clientConfig.targetKeywords.map((k) => `   - ${k}`).join('\n') : '   None provided'}

2. COMPETITOR KEYWORD GAPS (keywords competitors rank for, we don't):
${ahrefsData.keywordGaps.slice(0, 10).map((k) => `   - "${k.keyword}" ; vol ${k.volume}, KD ${k.keyword_difficulty}`).join('\n') || '   None identified yet'}

3. GSC QUICK WINS (positions 5–20 ; content exists but needs strengthening):
${gscData.quickWins.slice(0, 8).map((q) => `   - "${q.keys?.[0]}" ; pos ${q.position?.toFixed(1)}, ${q.impressions} impressions`).join('\n') || '   None identified'}

4. EXISTING RANKING QUERIES (reinforce with supporting content):
${gscData.current.topQueries.slice(0, 10).map((q) => `   - "${q.keys?.[0]}" ; ${q.clicks} clicks, pos ${q.position?.toFixed(1)}`).join('\n') || '   None'}
${verticalContext}${aiGapNote}

Return ONLY valid JSON ; no markdown, no explanation. Return exactly ${totalArticles} items with ${articlesPerWeek} items per week (weeks 1–4):
[
  {
    "week": 1,
    "title": "Suggested page/post title",
    "targetKeyword": "primary keyword",
    "vertical": "roofing|hvac|plumbing|electrical|landscaping|etc",
    "verticalTier": 1,
    "contentType": "blog post|service page|landing page|case study|FAQ page|how-to guide|comparison post|listicle|data roundup",
    "aiFormat": "standard|faq|how-to|comparison|what-is|listicle|data-roundup",
    "source": "target keyword|competitor gap|quick win|ranking reinforcement|ai visibility",
    "rationale": "Why this piece now ; reference the specific keyword or data point. For AI-format content, note which AI schema type it enables."
  }
]

Aim for variety across content types and keyword sources. For answer-format pieces, the title must sound like a question someone would type into ChatGPT. Do not repeat the same keyword or topic twice.

TITLE RULES: Use natural, direct language. Do NOT use "The Complete Guide to...", "The Ultimate Guide to...", "Everything You Need to Know About...", or any generic template-style title patterns ; these sound like AI content. Write titles that sound like a real person explaining something useful.
${existingArticles.length ? `
EXISTING ARTICLES (DO NOT duplicate these topics ; they are already published or scheduled):
${existingArticles.map((t) => `   - "${t}"`).join('\n')}
` : ''}`, 8192);
    })(),

    // 5. AI visibility narrative
    sa ? ask(`You are writing the AI Visibility section of an SEO report for ${clientConfig.name} (${clientConfig.domain}).

${businessContext}

${aiVisibilityContext}

Write 2 paragraphs for a business owner:
1. Explain what "AI visibility" means in plain language ; how ChatGPT, Google AI Overviews, Perplexity, and Bing Copilot decide what sites to cite ; and what the schema score of ${sa.schemaScore}/100 means for this site right now.
2. Name the 2-3 most impactful actions to take this month. Be specific: name the schema type, which page to add it to, and why it matters. Focus on the gaps that will move the needle fastest for AI citations.

Do NOT include any headings, titles, markdown formatting, or labels ; output only the paragraph text itself. Write for a non-technical business owner.`)
      : Promise.resolve(null),

    // 6. Performance highlights narrative ("Where We're Winning")
    ask(`You are writing the "Where We're Winning" section of an SEO report for ${clientConfig.name} (${clientConfig.domain}).

${businessContext}

${gscSummary}

Write 1–2 paragraphs highlighting what is working well. Focus on:
- Top performing keywords and their positions
- Pages driving the most traffic
- Any keywords ranking in the top 10 (these are wins)
- Positive trends in clicks, impressions, or position

Be specific with numbers. Write for a business owner ; no jargon. Do NOT include any headings, titles, markdown formatting, or labels ; output only the paragraph text itself.`),

    // 7. Coverage gap narrative
    ask(`You are writing the "Coverage Gaps" section of an SEO report for ${clientConfig.name} (${clientConfig.domain}).

${businessContext}

${targetKeywordsText}

${coverageGapContext}

Keyword gaps from Ahrefs (competitors rank, we don't):
${ahrefsData.keywordGaps.slice(0, 10).map((k) => `  "${k.keyword}" ; vol ${k.volume}, KD ${k.keyword_difficulty}`).join('\n') || '  None identified'}

${competitorsListText}

Write 1–2 paragraphs about where the site is missing keyword coverage. Discuss:
- Target keywords we don't rank for at all
- Themes or categories competitors cover that we don't
- The business impact of these gaps

Be specific. Write for a business owner ; no jargon. Do NOT include any headings, titles, markdown formatting, or labels ; output only the paragraph text itself.`),

    // 8. Competitor landscape narrative
    ask(`You are writing the "Competitor Landscape" section of an SEO report for ${clientConfig.name} (${clientConfig.domain}).

${businessContext}

${competitorsListText}
${competitorDRsText}
${competitorComparisonText}

Write 1–2 paragraphs about the competitive positioning. Discuss:
- Where competitors outrank us on important keywords
- How our Domain Rating compares to competitors
- What this means for our SEO strategy

If competitor data is limited (new domain), acknowledge that and focus on the DR gap. Be specific with numbers. Write for a business owner ; no jargon. Do NOT include any headings, titles, markdown formatting, or labels ; output only the paragraph text itself.`),

    // 9. Backlink profile & strategy narrative
    ask(`You are writing the "Backlink Profile & Strategy" section of an SEO report for ${clientConfig.name} (${clientConfig.domain}).

${businessContext}

Our backlink stats:
  Domain Rating: ${ahrefsData.domainRating ?? 'N/A'}
  Referring Domains: ${ahrefsData.referringDomains ?? 'N/A'}

${competitorDRsText}

Write 1–2 paragraphs about:
- Our current backlink profile strength (DR and referring domains)
- The gap between our DR and competitor DRs
- A plain-language strategy for what types of links to pursue (local citations, guest posts, partnerships, directories, etc.)

Be specific with numbers. Write for a business owner ; no jargon. Do NOT include any headings, titles, markdown formatting, or labels ; output only the paragraph text itself.`),
  ]);

  // Parse JSON outputs. Claude occasionally wraps the JSON array in a sentence
  // of explanation before/after the code block, so extract the bracketed array
  // explicitly rather than trusting the whole string to parse.
  let taskList = [];
  try {
    const cleaned = taskListRaw
      .replace(/```json\s*/gi, '')
      .replace(/```\s*/g, '')
      .trim();
    const match = cleaned.match(/\[[\s\S]*\]/);
    taskList = JSON.parse(match ? match[0] : cleaned);
    if (!Array.isArray(taskList)) taskList = [];
  } catch (e) {
    console.warn('  ⚠ Could not parse task list JSON:', e.message);
    console.warn('  Raw output:', taskListRaw?.slice(0, 400));
    taskList = [];
  }

  // Inject SERP-intel gap tasks (architecture-level recommendations driven by
  // live SERP data for money keywords). These are deterministic, prepended so
  // they surface as high-priority in the monthly list, and de-duped against
  // any taskList items that reference the same keyword + slug.
  if (serpIntel) {
    const serpTasks = gapsToTasks(serpIntel);
    if (serpTasks.length) {
      const existing = new Set(taskList.map((t) => (t.task || '').toLowerCase()));
      const fresh = serpTasks.filter((t) => !existing.has((t.task || '').toLowerCase()));
      taskList = [...fresh, ...taskList];
      console.log(`    + ${fresh.length} SERP-intel task(s) injected`);
    }
  }

  let contentCalendar = [];
  try {
    // Strip markdown fences, handle varied formatting from Claude
    const cleaned = contentCalRaw
      .replace(/```json\s*/gi, '')
      .replace(/```\s*/g, '')
      .trim();
    // Extract JSON array if wrapped in extra text
    const match = cleaned.match(/\[[\s\S]*\]/);
    contentCalendar = JSON.parse(match ? match[0] : cleaned);
    if (!Array.isArray(contentCalendar)) contentCalendar = [];
  } catch (e) {
    console.warn('  ⚠ Could not parse content calendar JSON:', e.message);
    console.warn('  Raw output:', contentCalRaw?.slice(0, 200));
  }

  return {
    executiveSummary,
    retrospectiveNarrative,
    taskList,
    contentCalendar,
    aiVisibilityNarrative,
    performanceHighlights,
    coverageGapNarrative,
    competitorNarrative,
    backlinkNarrative,
  };
}
