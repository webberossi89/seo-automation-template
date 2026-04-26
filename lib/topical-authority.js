/**
 * lib/topical-authority.js
 * Topical authority analysis ; does the site demonstrate depth and breadth
 * in its subject area through clustered, interlinked content?
 *
 * Google (and AI answer engines) prefer sites that comprehensively cover a
 * topic through a pillar-cluster structure: one authoritative pillar page
 * per theme, supported by cluster articles that link to the pillar. Sites
 * with scattered content that doesn't interlink meaningfully have weak
 * topical authority even if individual pages are high quality.
 *
 * This module builds a deterministic "scaffold" from the data the pipeline
 * already has (page titles, slugs, target keywords, competitor keyword
 * gaps, GSC top queries) and surfaces the cluster map, weak clusters,
 * orphan pages, and topic gaps to the analysis prompt.
 *
 * No additional HTTP calls ; operates purely on in-memory data.
 */

// --------------------------------------------------------------------------
// Tokenization helpers
// --------------------------------------------------------------------------

const STOPWORDS = new Set([
  // English fillers
  'a','an','and','are','as','at','be','but','by','for','from','has','have',
  'how','i','if','in','into','is','it','its','of','on','or','that','the',
  'this','to','was','were','what','when','where','which','who','why','will',
  'with','your','you','our','we','us','they','them','their','not','no','do',
  'does','can','should','would','could','about','these','those','here',
  'there','get','make','need','use','used','using','one','two','three',
  'way','ways','more','most','great','good','new','know','very','really',
  'should','versus','vs','amp','than','then','only','also','even','just',
  'over','off','out','out','than','some','any','per','every','each',
  // Content structure words ; kill noise from titles/paths like "complete guide"
  'step','steps','guide','complete','ultimate','top','year','years',
  'post','posts','article','articles','page','pages','blog','blogs','news',
  'home','index','category','categories','tag','tags','archive','archives',
  'about','contact','faq','faqs','services','pricing',
  // Years ; always noise
  '2020','2021','2022','2023','2024','2025','2026','2027',
]);

const URL_SEGMENT_STOPWORDS = new Set([
  // Path fragments that show up from slugs but aren't actual topics
  'www','html','htm','php','aspx','index','default',
  // CMS / plugin artifacts that show up in URL paths
  'item','items','wp-content','wp-admin','uploads','attachment',
  'node','admin','edit','preview','draft',
]);

function tokenize(text = '') {
  return text
    .toLowerCase()
    .replace(/['']/g, '')
    .replace(/[/_-]+/g, ' ')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter((w) =>
      w
      && w.length > 3
      && !/^\d+$/.test(w)
      && !STOPWORDS.has(w)
      && !URL_SEGMENT_STOPWORDS.has(w)
    );
}

// --------------------------------------------------------------------------
// Scaffolding ; heuristic clustering of pages by shared tokens
// --------------------------------------------------------------------------

/**
 * Build a token → page[] reverse index so we can spot themes that recur
 * across multiple pages (candidate clusters).
 */
function buildTokenIndex(pages) {
  const index = new Map();
  for (const page of pages) {
    const tokens = new Set([...tokenize(page.title || ''), ...tokenize(page.path || '')]);
    for (const tok of tokens) {
      if (!index.has(tok)) index.set(tok, []);
      index.get(tok).push(page.url);
    }
  }
  return index;
}

/**
 * Find clusters by picking high-frequency tokens that appear on >= 3 pages
 * and grouping the matching pages under each theme. Pages may appear in
 * multiple clusters ; that's fine and accurate (a post about "roofing
 * Google Ads" belongs to both the "roofing" cluster and the "google ads"
 * cluster).
 */
function discoverClusters(pages, { minPagesPerCluster = 3 } = {}) {
  const tokenIndex = buildTokenIndex(pages);
  const pageByUrl = new Map(pages.map((p) => [p.url, p]));

  const candidates = [...tokenIndex.entries()]
    .filter(([, urls]) => urls.length >= minPagesPerCluster)
    .sort(([, a], [, b]) => b.length - a.length);

  const clusters = [];
  for (const [theme, urls] of candidates) {
    const members = urls.map((u) => pageByUrl.get(u)).filter(Boolean);
    clusters.push({
      theme,
      pageCount: members.length,
      pages: members.map((m) => ({ url: m.url, path: m.path, title: m.title })),
    });
  }
  return clusters;
}

/**
 * A page is considered "orphan from clusters" if no theme with
 * minPagesPerCluster pages contains it. These are content pieces that
 * don't fit any emerging theme ; candidates to either build into a new
 * cluster, fold into an existing one, or sunset.
 */
function findOrphanPages(pages, clusters) {
  const covered = new Set();
  for (const c of clusters) {
    for (const p of c.pages) covered.add(p.url);
  }
  return pages.filter((p) => !covered.has(p.url));
}

// --------------------------------------------------------------------------
// Target keyword coverage ; are we covering what we WANT to rank for?
// --------------------------------------------------------------------------

/**
 * For each target keyword from clientConfig.targetKeywords, check whether
 * any existing page title / path references it. Returns the list of target
 * keywords WITHOUT matching content (missing-topic signal for the prompt).
 */
function findUncoveredTargetKeywords(targetKeywords, pages) {
  const pageText = pages.map((p) => `${p.title || ''} ${p.path || ''}`.toLowerCase()).join(' | ');
  return (targetKeywords || []).filter((kw) => {
    const tokens = tokenize(kw).filter((t) => t.length > 3);
    // Require the majority of tokens to appear somewhere in site content
    const hits = tokens.filter((t) => pageText.includes(t)).length;
    return tokens.length === 0 || hits < Math.ceil(tokens.length * 0.6);
  });
}

// --------------------------------------------------------------------------
// Competitor topic gaps ; themes competitors cover that we don't
// --------------------------------------------------------------------------

/**
 * Build a per-theme view of competitor keyword gaps. Uses the keywordGaps
 * array from ahrefsData (competitor keywords we don't rank for) and groups
 * them by shared tokens. Themes with 3+ competitor keywords are real gaps.
 */
function findCompetitorTopicGaps(keywordGaps) {
  if (!keywordGaps?.length) return [];
  const themeMap = new Map();
  for (const kw of keywordGaps) {
    const tokens = tokenize(kw.keyword);
    for (const t of tokens) {
      if (!themeMap.has(t)) themeMap.set(t, { theme: t, keywords: [], totalVolume: 0 });
      const bucket = themeMap.get(t);
      bucket.keywords.push({ keyword: kw.keyword, volume: kw.volume || 0, kd: kw.keyword_difficulty ?? null });
      bucket.totalVolume += kw.volume || 0;
    }
  }
  return [...themeMap.values()]
    .filter((g) => g.keywords.length >= 3)
    .sort((a, b) => b.totalVolume - a.totalVolume)
    .slice(0, 10);
}

// --------------------------------------------------------------------------
// Main entry
// --------------------------------------------------------------------------

/**
 * Build the topical authority scaffold for a client.
 *
 * @param {object} opts
 * @param {object} opts.clientConfig - from config/clients.js
 * @param {Array}  opts.pages - [{ url, path, title }] ; flatten of GSC topPages + sitemap URLs
 * @param {Array}  opts.keywordGaps - from ahrefsData.keywordGaps
 * @param {Array}  [opts.existingClusters] - client-configured pillars (if any)
 * @returns {object} topicalAuthority
 */
export function analyzeTopicalAuthority({ clientConfig, pages, keywordGaps, existingClusters }) {
  const normalized = (pages || [])
    .map((p) => {
      const url = p.url || p.keys?.[0];
      if (!url) return null;
      let path = p.path;
      if (!path) {
        try { path = new URL(url).pathname; } catch { path = url; }
      }
      return { url, path, title: p.title || '' };
    })
    .filter(Boolean);

  const clusters = discoverClusters(normalized);
  const orphans = findOrphanPages(normalized, clusters);
  const uncoveredTargetKeywords = findUncoveredTargetKeywords(clientConfig?.targetKeywords, normalized);
  const competitorGaps = findCompetitorTopicGaps(keywordGaps);

  // Classify cluster strength
  const clustersWithStrength = clusters.map((c) => ({
    ...c,
    strength: c.pageCount >= 8 ? 'strong'
      : c.pageCount >= 5 ? 'moderate'
      : 'weak',
    hasPillarCandidate: c.pages.some((p) => !/\/blog\//i.test(p.path)), // non-blog page suggests a pillar/service page
  }));

  const weakClusters = clustersWithStrength.filter((c) => c.strength === 'weak');
  const clustersWithoutPillar = clustersWithStrength.filter((c) => !c.hasPillarCandidate);

  return {
    generatedAt: new Date().toISOString(),
    pageCount: normalized.length,
    clusterCount: clusters.length,
    clusters: clustersWithStrength,
    weakClusters,
    clustersWithoutPillar,
    orphanPageCount: orphans.length,
    orphanPages: orphans.slice(0, 10),
    uncoveredTargetKeywords,
    competitorTopicGaps: competitorGaps,
    configuredPillars: existingClusters || clientConfig?.topicalPillars || null,
  };
}

/**
 * Format the scaffold for the Claude analysis prompt.
 */
export function formatTopicalAuthorityForPrompt(ta) {
  if (!ta) return '\nTopical authority: no data.\n';
  const lines = [
    '',
    'Topical Authority Scaffold:',
    `  Pages analysed: ${ta.pageCount}  |  Clusters discovered: ${ta.clusterCount}  |  Orphan pages: ${ta.orphanPageCount}`,
  ];
  if (ta.clusters.length) {
    lines.push(`  Top clusters (theme, page count, strength):`);
    for (const c of ta.clusters.slice(0, 8)) {
      lines.push(`    - "${c.theme}" ; ${c.pageCount} pages [${c.strength}${c.hasPillarCandidate ? '' : ', no pillar candidate'}]`);
    }
  }
  if (ta.weakClusters.length) {
    lines.push(`  Weak clusters (< 5 pages ; need depth): ${ta.weakClusters.map((c) => c.theme).join(', ')}`);
  }
  if (ta.clustersWithoutPillar.length) {
    lines.push(`  Clusters missing a pillar page (all blog, no hub): ${ta.clustersWithoutPillar.map((c) => c.theme).join(', ')}`);
  }
  if (ta.uncoveredTargetKeywords.length) {
    lines.push(`  Target keywords with NO matching content on site: ${ta.uncoveredTargetKeywords.slice(0, 8).map((k) => `"${k}"`).join(', ')}`);
  }
  if (ta.competitorTopicGaps.length) {
    lines.push(`  Competitor topic gaps (themes we don't cover, competitors rank for, by volume):`);
    for (const g of ta.competitorTopicGaps.slice(0, 6)) {
      const sample = g.keywords.slice(0, 3).map((k) => `"${k.keyword}"`).join(', ');
      lines.push(`    - "${g.theme}" ; ${g.keywords.length} competitor keywords, ${g.totalVolume} total volume (e.g. ${sample})`);
    }
  }
  if (ta.orphanPageCount > 0) {
    lines.push(`  Sample orphan pages (don't fit any cluster ; consolidate or build around):`);
    for (const o of ta.orphanPages.slice(0, 5)) {
      lines.push(`    - ${o.path}`);
    }
  }
  return lines.join('\n');
}
