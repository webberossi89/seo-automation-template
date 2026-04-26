/**
 * lib/backlinks.js
 * Backlink intelligence module. Pulls URL-level backlink data from Ahrefs v3
 * for the client and each configured competitor, then computes per-prospect
 * playbook cards: source URL + anchor + topical relevance + recommended
 * target page on our site + outreach strategy.
 *
 * The older version of this file pulled refdomains (domain-only) and rank
 * by coverage × DR. That produced a list of domains without context ; no
 * way to know what content earned the link, what anchor was used, or which
 * of our pages the link should point to. Every gap prospect looked
 * identical at the prompt level.
 *
 * The rewrite fetches site-explorer/backlinks instead (URL-level) and
 * augments each prospect with:
 *   - exemplarLink: the single best link from this source to any competitor
 *     (source URL, anchor text, target URL on competitor, link type)
 *   - topicalRelevance: 0-1 score based on anchor + source-URL-slug
 *     overlap with our target keywords and cluster themes
 *   - recommendedTargetPage: which of OUR pages the link should point to
 *   - recommendedStrategy: concrete outreach playbook per prospect
 *     (directory-submit | guest-post | resource-page | broken-link |
 *     digital-pr | local-partnership | local-citation | community-engagement)
 *
 * The composite rank is now:
 *   coverage × DR × topicalRelevance × dofollow_bonus
 *
 * ~8 Ahrefs credits per client per month (1 per competitor + 1 for us).
 */

import 'dotenv/config';
import { withRetry } from './utils.js';

const BASE_URL = 'https://api.ahrefs.com/v3';
const MAX_BACKLINKS_PER_TARGET = 500;  // per competitor ; Ahrefs allows higher but this is plenty
const MIN_PROSPECT_DR = 10;            // below this, too low value to pursue
const MIN_COMPETITOR_COVERAGE = 2;     // domain must link to 2+ competitors to count as gap

async function ahrefsGet(endpoint, params) {
  return withRetry(async () => {
    const url = new URL(`${BASE_URL}/${endpoint}`);
    Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
    const res = await fetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${process.env.AHREFS_API_KEY}`,
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      const text = await res.text();
      const err = new Error(`Ahrefs ${endpoint} → ${res.status}: ${text}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }, { label: `Ahrefs ${endpoint}` });
}

/**
 * Pull referring domains for our own site ; used for velocity + lost-link
 * detection. Simpler endpoint; we don't need URL-level data on our own
 * incoming links (yet).
 */
async function fetchOurRefdomains(target) {
  try {
    // Ahrefs v3 refdomains fields: domain, domain_rating, links_to_target,
    // dofollow_links, first_seen, last_seen, is_root_domain, is_spam.
    // (Older versions exposed a `backlinks` column ; renamed to
    // `links_to_target` in v3.)
    const res = await ahrefsGet('site-explorer/refdomains', {
      target,
      mode: 'domain',
      limit: 200,
      select: 'domain,domain_rating,links_to_target,dofollow_links,first_seen,last_seen,is_spam',
      order_by: 'domain_rating:desc',
    });
    return res?.refdomains || [];
  } catch (err) {
    console.warn(`  ⚠ refdomains for ${target}: ${err.message}`);
    return [];
  }
}

/**
 * Pull URL-level backlinks pointing AT a competitor. These are the
 * individual page-to-page edges ; source URL, target URL, anchor text.
 */
async function fetchCompetitorBacklinks(competitor) {
  try {
    // Ahrefs v3 endpoint is /site-explorer/all-backlinks.
    // We dedupe per source-domain manually in pullBacklinkIntel (see the
    // `seen` set in the aggregation loop) since Ahrefs v3 doesn't accept
    // aggregation=one_per_domain. Ordering by domain_rating_source:desc
    // plus the per-domain dedupe yields the highest-DR exemplar link per
    // source domain.
    const res = await ahrefsGet('site-explorer/all-backlinks', {
      target: competitor,
      mode: 'domain',
      limit: MAX_BACKLINKS_PER_TARGET,
      select: 'url_from,url_to,anchor,is_dofollow,domain_rating_source,first_seen,last_seen,link_type',
      order_by: 'domain_rating_source:desc',
      history: 'live',
    });
    return res?.backlinks || [];
  } catch (err) {
    console.warn(`  ⚠ all-backlinks for ${competitor}: ${err.message}`);
    return [];
  }
}

// --------------------------------------------------------------------------
// Classification ; smarter than regex-on-domain-name
// --------------------------------------------------------------------------

const CLASS_PATTERNS = {
  directory:   /\b(directory|listings?|bizdir|localgrid|clutch|goodfirms|g2|capterra|trustpilot|yelp|bbb\.|chamber)\b/,
  authority:   /\.gov$|\.edu$|\.gov\.|\.edu\./,
  publication: /\b(blog|mag(azine)?|times|media|news|journal|press|wire|inc\.com|forbes|entrepreneur|hubspot|moz\.com|ahrefs\.com|semrush|searchengineland|searchenginejournal)\b/,
  local:       /\b(chamber|city|local|metro|county|downtown)\b/,
  review:      /\b(review(s)?|ratings?|bestof)\b/,
  community:   /(reddit\.|quora\.|stackoverflow|indiehackers|linkedin\.com\/pulse|medium\.com)/,
};

/**
 * Classify from the domain name alone (fast fallback).
 * Returns one of: directory | authority | publication | local | review |
 * community | general
 */
function classifyByDomainName(domain) {
  const d = domain.toLowerCase();
  for (const [cls, re] of Object.entries(CLASS_PATTERNS)) {
    if (re.test(d)) return cls;
  }
  return 'general';
}

/**
 * Classify from the exemplar source URL path + anchor text. More accurate
 * than domain-only since many real publications don't have "blog" or "news"
 * in the hostname (hookagency.com, scorpion.co, etc.).
 */
function classifyFromLink(exemplarLink, domainClass) {
  if (!exemplarLink) return domainClass;
  const url = (exemplarLink.url_from || exemplarLink.sourceUrl || '').toLowerCase();
  const anchor = (exemplarLink.anchor || '').toLowerCase();

  // URL path heuristics
  if (/\/(blog|post|article|news|insights|resources|learn)\//.test(url)) return 'publication';
  if (/\/(directory|listings?|companies|agencies|find-a)\//.test(url)) return 'directory';
  if (/\/(forum|thread|discussion|q\/)/.test(url)) return 'community';
  if (/\/(events?|webinar|conference)\//.test(url)) return 'event';
  if (/\/(guest|contributor|author)\//.test(url)) return 'publication';

  // Anchor heuristics ; naked URL suggests a mention, branded suggests a citation
  if (/^https?:\/\//.test(anchor) || anchor === '') return domainClass;

  return domainClass;
}

// --------------------------------------------------------------------------
// Topical relevance scoring
// --------------------------------------------------------------------------

const TOPIC_STOPWORDS = new Set([
  'the','a','an','and','or','for','with','from','of','to','in','on','at',
  'by','as','is','are','was','were','be','been','being','that','this',
  'these','those','we','us','our','they','them','their','you','your',
  'best','top','guide','complete','ultimate','how','what','why','when',
  'where','2024','2025','2026','2027','new','old',
]);

function extractTokens(text) {
  if (!text) return new Set();
  const tokens = text.toLowerCase()
    .replace(/['']/g, '')
    .replace(/[/_-]+/g, ' ')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 2 && !TOPIC_STOPWORDS.has(t) && !/^\d+$/.test(t));
  return new Set(tokens);
}

/**
 * Score a prospect's topical relevance to the client 0-1.
 * Uses token-overlap between (anchor + source URL path) and
 * (target keywords + cluster themes + business description).
 */
function scoreTopicalRelevance(prospect, clientConfig, clusters = []) {
  const ours = new Set();
  for (const kw of clientConfig.targetKeywords || []) extractTokens(kw).forEach((t) => ours.add(t));
  for (const c of clusters || []) extractTokens(c.theme).forEach((t) => ours.add(t));
  if (clientConfig.businessDescription) {
    extractTokens(clientConfig.businessDescription).forEach((t) => ours.add(t));
  }
  if (ours.size === 0) return 0.5; // neutral ; no input signal

  const theirs = new Set();
  const src = prospect.exemplarLink?.sourceUrl || '';
  const anchor = prospect.exemplarLink?.anchor || '';
  try {
    const path = new URL(src).pathname;
    extractTokens(path).forEach((t) => theirs.add(t));
  } catch {}
  extractTokens(anchor).forEach((t) => theirs.add(t));
  if (theirs.size === 0) return 0.3; // can't tell ; penalize slightly

  let overlap = 0;
  for (const t of theirs) if (ours.has(t)) overlap += 1;
  const relevance = overlap / Math.min(theirs.size, 8);
  return Math.min(1, Math.max(0, relevance));
}

// --------------------------------------------------------------------------
// Link target page matching
// --------------------------------------------------------------------------

/**
 * Recommend which of OUR pages should receive this backlink. Picks the page
 * with highest token overlap between our page (title + slug) and the
 * prospect's anchor + source-page slug.
 */
function recommendTargetPage(prospect, ourPages) {
  if (!ourPages?.length) return null;
  const theirs = new Set();
  const src = prospect.exemplarLink?.sourceUrl || '';
  const anchor = prospect.exemplarLink?.anchor || '';
  try {
    const path = new URL(src).pathname;
    extractTokens(path).forEach((t) => theirs.add(t));
  } catch {}
  extractTokens(anchor).forEach((t) => theirs.add(t));
  if (theirs.size === 0) return null;

  let best = null;
  let bestScore = 0;
  for (const page of ourPages) {
    const ourTokens = new Set([
      ...extractTokens(page.title || ''),
      ...extractTokens(page.path || page.url || ''),
    ]);
    let overlap = 0;
    for (const t of theirs) if (ourTokens.has(t)) overlap += 1;
    if (overlap > bestScore) {
      bestScore = overlap;
      best = page;
    }
  }
  if (!best || bestScore === 0) return null;
  return { url: best.url, path: best.path, matchScore: bestScore };
}

// --------------------------------------------------------------------------
// Strategy assignment per prospect
// --------------------------------------------------------------------------

function recommendStrategy(prospect) {
  const kind = prospect.type;
  const link = prospect.exemplarLink;
  const dofollow = link?.is_dofollow;

  // Strategy selection logic ; each prospect gets exactly one recommended strategy
  switch (kind) {
    case 'directory':
      return 'directory-submit';
    case 'authority':
      return 'resource-page';
    case 'publication':
      // If the competitor's link is in a blog post, we can pitch a guest
      // post or a resource mention. Otherwise digital PR.
      return /\/(guest|contributor|author)\//.test(link?.sourceUrl || '')
        ? 'guest-post'
        : 'digital-pr';
    case 'local':
      return 'local-partnership';
    case 'review':
      return 'review-submission';
    case 'community':
      return 'community-engagement';
    case 'event':
      return 'event-sponsorship';
    default:
      return dofollow ? 'broken-link' : 'mention-pitch';
  }
}

// --------------------------------------------------------------------------
// Main entry
// --------------------------------------------------------------------------

/**
 * Pull enriched backlink intelligence for a client.
 *
 * @param {object} clientConfig - from config/clients.js (needs domain, competitors, targetKeywords)
 * @param {object} priorBacklinkData - optional previous month's backlinks.json
 * @param {object} context - optional extras passed from 02-pull-ahrefs
 * @param {Array}  [context.clusters] - from lib/topical-authority.js
 * @param {Array}  [context.ourPages] - [{url, path, title}] for target page recommendation
 * @returns {object} backlinks intel
 */
export async function pullBacklinkIntel(clientConfig, priorBacklinkData = null, context = {}) {
  const target = clientConfig.domain;
  const competitors = clientConfig.competitors || [];
  const { clusters = [], ourPages = [] } = context;

  // 1. Our refdomains (for velocity + lost-link detection)
  const ourRefdomains = await fetchOurRefdomains(target);
  const ourDomainSet = new Set(ourRefdomains.map((r) => r.domain?.toLowerCase()).filter(Boolean));

  // 2. URL-level backlinks for each competitor. Serialized with a small
  // delay to stay under Ahrefs' per-minute rate limit (we saw 401s when
  // pulling 7 competitors in parallel; once-per-second is safe).
  const competitorBacklinkMap = {};
  for (const comp of competitors) {
    competitorBacklinkMap[comp] = await fetchCompetitorBacklinks(comp);
    await new Promise((r) => setTimeout(r, 1000));
  }

  // 3. Aggregate per source-domain across all competitors
  // domain -> { competitors: Set, bestDR, bestLink, totalLinks }
  const prospectMap = new Map();
  for (const [comp, backlinks] of Object.entries(competitorBacklinkMap)) {
    // Dedupe per source domain within this competitor's link list
    const seen = new Set();
    for (const bl of backlinks) {
      const srcUrl = bl.url_from || bl.source_url;
      if (!srcUrl) continue;
      let domain;
      try { domain = new URL(srcUrl).hostname.toLowerCase().replace(/^www\./, ''); } catch { continue; }
      if (seen.has(domain)) continue; // one per source domain per competitor
      seen.add(domain);
      if (ourDomainSet.has(domain)) continue; // already linking to us
      if (domain === target.toLowerCase().replace(/^www\./, '')) continue;

      const dr = bl.domain_rating_source || bl.domain_rating || 0;
      const entry = prospectMap.get(domain) || {
        domain,
        dr,
        competitors: new Set(),
        exemplarLink: null,
        bestDRSeen: 0,
      };
      entry.competitors.add(comp);
      entry.dr = Math.max(entry.dr, dr);
      // Keep the highest-DR exemplar as the representative link
      if (dr >= entry.bestDRSeen) {
        entry.bestDRSeen = dr;
        entry.exemplarLink = {
          sourceUrl:  srcUrl,
          targetUrl:  bl.url_to,
          anchor:     bl.anchor || '',
          is_dofollow: bl.is_dofollow !== false,
          linkType:   bl.link_type || null,
          toCompetitor: comp,
          dr,
        };
      }
      prospectMap.set(domain, entry);
    }
  }

  // 4. Build prospect list with enrichment
  let prospects = [...prospectMap.values()]
    .filter((p) => p.competitors.size >= MIN_COMPETITOR_COVERAGE)
    .filter((p) => p.dr >= MIN_PROSPECT_DR)
    .map((p) => {
      const domainClass = classifyByDomainName(p.domain);
      const type = classifyFromLink(p.exemplarLink, domainClass);
      const prospect = {
        domain: p.domain,
        dr: p.dr,
        linkingCompetitorCount: p.competitors.size,
        linkingCompetitors: [...p.competitors],
        type,
        exemplarLink: p.exemplarLink,
      };
      prospect.topicalRelevance = scoreTopicalRelevance(prospect, clientConfig, clusters);
      prospect.recommendedTargetPage = recommendTargetPage(prospect, ourPages);
      prospect.recommendedStrategy = recommendStrategy(prospect);
      const dofollowBonus = prospect.exemplarLink?.is_dofollow ? 1 : 0.7;
      prospect.compositeRank = Math.round(
        prospect.linkingCompetitorCount * prospect.dr * (0.3 + prospect.topicalRelevance * 0.7) * dofollowBonus * 10,
      ) / 10;
      return prospect;
    })
    .sort((a, b) => b.compositeRank - a.compositeRank)
    .slice(0, 50);

  // 5. Lost domains (prior month had these, we don't now)
  let lostDomains = [];
  if (priorBacklinkData?.ourRefdomains) {
    const priorSet = new Map(
      (priorBacklinkData.ourRefdomains || []).map((r) => [r.domain?.toLowerCase(), r]),
    );
    for (const [d, prior] of priorSet.entries()) {
      if (!d || ourDomainSet.has(d)) continue;
      lostDomains.push({
        domain: d,
        dr: prior.domain_rating || 0,
        lastSeenAt: prior.last_visited || null,
      });
    }
    lostDomains = lostDomains.sort((a, b) => b.dr - a.dr).slice(0, 20);
  }

  // 6. Velocity
  const ourRefdomainCount = ourRefdomains.length;
  const priorRefdomainCount = priorBacklinkData?.ourRefdomainCount || 0;
  const velocityMoM = ourRefdomainCount - priorRefdomainCount;

  // 7. Roll-ups for the prompt
  const byType = prospects.reduce((m, p) => { m[p.type] = (m[p.type] || 0) + 1; return m; }, {});
  const byStrategy = prospects.reduce((m, p) => { m[p.recommendedStrategy] = (m[p.recommendedStrategy] || 0) + 1; return m; }, {});

  return {
    generatedAt: new Date().toISOString(),
    target,
    competitorCount: competitors.length,
    ourRefdomainCount,
    ourRefdomains,
    priorRefdomainCount,
    velocityMoM,
    prospectCount: prospects.length,
    prospects,
    gapByType: byType,
    gapByStrategy: byStrategy,
    lostDomainCount: lostDomains.length,
    lostDomains,
  };
}

/**
 * Format the backlink intel block for the Claude analysis prompt.
 */
export function formatBacklinkIntelForPrompt(intel) {
  if (!intel) return '\nBacklink data: not available this month.\n';
  const lines = [
    '',
    'Backlink Intelligence:',
    `  Our referring domains: ${intel.ourRefdomainCount} (MoM change: ${intel.velocityMoM >= 0 ? '+' : ''}${intel.velocityMoM})`,
    `  Competitors analysed: ${intel.competitorCount}`,
    `  Gap prospects (link to ${2}+ competitors, DR >= ${MIN_PROSPECT_DR}, not us): ${intel.prospectCount}`,
  ];
  if (Object.keys(intel.gapByType || {}).length) {
    lines.push(`  By type: ${Object.entries(intel.gapByType).map(([t, n]) => `${t}:${n}`).join(', ')}`);
  }
  if (Object.keys(intel.gapByStrategy || {}).length) {
    lines.push(`  By recommended strategy: ${Object.entries(intel.gapByStrategy).map(([t, n]) => `${t}:${n}`).join(', ')}`);
  }
  if (intel.prospects?.length) {
    lines.push('  Top 12 prospects (rank, domain, DR, coverage, relevance, strategy, exemplar anchor):');
    for (const p of intel.prospects.slice(0, 12)) {
      const rel = Math.round(p.topicalRelevance * 100);
      const tgt = p.recommendedTargetPage ? ` → pitch our ${p.recommendedTargetPage.path}` : '';
      const anchor = p.exemplarLink?.anchor ? ` | anchor: "${p.exemplarLink.anchor.slice(0, 40)}"` : '';
      lines.push(`    - [${p.compositeRank}] ${p.domain} (DR ${p.dr}, ${p.linkingCompetitorCount}/${intel.competitorCount} competitors, relevance ${rel}%, strategy: ${p.recommendedStrategy})${tgt}${anchor}`);
    }
  }
  if (intel.lostDomainCount > 0) {
    lines.push(`  Lost referring domains (had last month, gone now): ${intel.lostDomainCount}`);
    for (const d of intel.lostDomains.slice(0, 5)) {
      lines.push(`    - ${d.domain} (DR ${d.dr})`);
    }
  }
  return lines.join('\n');
}
