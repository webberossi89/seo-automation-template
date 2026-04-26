/**
 * lib/schema.js
 * Schema / structured data auditor.
 *
 * Fetches key pages from the client's domain, extracts JSON-LD structured data,
 * and returns a schema audit report identifying:
 *   - Which schema types are present
 *   - Which recommended types are missing
 *   - Pages with no schema at all
 *   - FAQPage coverage (critical for Google AI Overviews)
 *   - E-E-A-T signals (Author, Organization, Review markup)
 */

/**
 * Schema types grouped by priority tier.
 *
 * `universal: true` means every site should have it regardless of content.
 * When a type is content-conditional (e.g. Video only matters if videos
 * exist on the site), set universal: false and add a `contentSignal`
 * function that decides whether the site has content the type applies to.
 */
const SCHEMA_PRIORITY = {
  critical: [
    { type: 'Organization',   universal: true,  reason: 'Brand entity recognition ; required for AI to understand who you are' },
    { type: 'LocalBusiness',  universal: true,  reason: 'Local entity signal ; critical for local AI Overviews' },
    { type: 'WebSite',        universal: true,  reason: 'Sitelinks search box and brand identity signal' },
    { type: 'FAQPage',        universal: true,  reason: 'Highest-impact schema for Google AI Overviews and featured snippets' },
  ],
  high: [
    { type: 'Service',        universal: true,  reason: 'Tells AI exactly what services are offered and for whom' },
    { type: 'Article',        universal: true,  reason: 'Content authority signal ; required on all blog/content pages' },
    { type: 'BlogPosting',    universal: true,  reason: 'Content authority signal for blog posts' },
    { type: 'HowTo',          universal: false, contentSignal: 'how-to-content', reason: 'High AI citation rate ; used in instructional content' },
    { type: 'SpeakableSpecification', universal: true, reason: 'Voice-search + AI Overview signal ; marks content sections suitable for audio output (Siri, Google Assistant, Perplexity TTS)' },
  ],
  medium: [
    { type: 'BreadcrumbList', universal: true,  reason: 'Navigation clarity for AI crawlers + rich results in SERPs' },
    { type: 'Person',         universal: true,  reason: 'E-E-A-T author signal ; adds credibility to content' },
    { type: 'Review',         universal: true,  reason: 'Trust signal ; AI tools surface review-backed content more often' },
    { type: 'AggregateRating',universal: true,  reason: 'Social proof signal ; increases AI Overview inclusion likelihood' },
    { type: 'VideoObject',    universal: false, contentSignal: 'video-embeds', reason: 'Video content appears in video carousels + richer SERPs when marked up with VideoObject' },
    { type: 'Event',          universal: false, contentSignal: 'events',       reason: 'Webinars, conferences, training get event rich results + Google Events carousel' },
    { type: 'CollectionPage', universal: false, contentSignal: 'category-pages', reason: 'Category/hub/tag pages get collection schema to clarify structure to AI' },
    { type: 'JobPosting',     universal: false, contentSignal: 'hiring-pages', reason: 'Job postings get the Google Jobs carousel ; tiny cost, huge SERP real estate if hiring' },
    { type: 'NewsArticle',    universal: false, contentSignal: 'news-content', reason: 'News/press content eligible for Top Stories carousel with NewsArticle schema' },
  ],
};

const ALL_RECOMMENDED = [
  ...SCHEMA_PRIORITY.critical,
  ...SCHEMA_PRIORITY.high,
  ...SCHEMA_PRIORITY.medium,
];

/**
 * Detect which content signals the sampled HTML contains. A site that has
 * zero videos shouldn't be flagged for missing VideoObject schema. A site
 * with no hiring page shouldn't be flagged for missing JobPosting.
 *
 * @param {Array<{url, html}>} fetchedPages - pages returned by fetchSchemas (we add html via the caller)
 * @param {Array<string>} pagePaths - url paths in the sitemap
 * @returns {object} map of signal → boolean
 */
function detectContentSignals(fetchedPages, pagePaths) {
  const combinedHtml = fetchedPages.map((p) => p.html || '').join('\n').toLowerCase();
  const pathSet = new Set(pagePaths);

  return {
    'how-to-content':
      /\bstep\s+\d+\b/.test(combinedHtml) ||
      /<ol\b[^>]*>/.test(combinedHtml) && /how\s+to|how\s+do\s+you/.test(combinedHtml),
    'video-embeds':
      /\b(youtube\.com\/embed|vimeo\.com\/video|wistia|loom\.com\/embed)\b/.test(combinedHtml) ||
      /<video\b[^>]*src=/.test(combinedHtml),
    'events':
      [...pathSet].some((p) => /\/(events?|webinars?|conferences?)\b/.test(p)) ||
      /\b(register for|upcoming\s+(event|webinar))\b/.test(combinedHtml),
    'category-pages':
      [...pathSet].some((p) => /\/(category|categories|topics?|tag|tags|industry|industries|verticals?)\b/.test(p)),
    'hiring-pages':
      [...pathSet].some((p) => /\/(careers?|jobs?|hiring|we-?re-hiring)\b/.test(p)) ||
      /\b(apply now|join our team|open positions)\b/.test(combinedHtml),
    'news-content':
      [...pathSet].some((p) => /\/(news|press|press-releases?|announcements?)\b/.test(p)),
  };
}

// Fallback paths if sitemap is unavailable
const FALLBACK_PATHS = [
  '/',
  '/about',
  '/about-us',
  '/services',
  '/contact',
  '/blog',
  '/faq',
];

const MAX_SCHEMA_URLS = 50;

/**
 * Fetch the client's sitemap and return a list of absolute URLs.
 * Returns empty array if sitemap is missing or unparseable.
 */
async function fetchSitemapUrls(baseUrl) {
  const candidates = [`${baseUrl}/sitemap.xml`, `${baseUrl}/sitemap_index.xml`];
  for (const candidate of candidates) {
    try {
      const res = await fetch(candidate, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SEO-System-Bot/1.0)' },
        signal: AbortSignal.timeout(8000),
        redirect: 'follow',
      });
      if (!res.ok) continue;
      const rawXml = await res.text();
      // Strip CDATA wrappers so our <loc> regex still matches when the
      // sitemap is emitted by WordPress SEO plugins (AIOSEO, Yoast).
      const xml = rawXml.replace(/<!\[CDATA\[|\]\]>/g, '');
      if (!xml.includes('<loc>')) continue;

      const urls = [...xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)].map((m) => m[1].trim());

      // Handle sitemap index by pulling first few child sitemaps
      if (xml.includes('<sitemapindex')) {
        const all = [];
        for (const child of urls.slice(0, 10)) {
          try {
            const childRes = await fetch(child, {
              headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SEO-System-Bot/1.0)' },
              signal: AbortSignal.timeout(8000),
            });
            if (childRes.ok) {
              const childXml = (await childRes.text()).replace(/<!\[CDATA\[|\]\]>/g, '');
              all.push(...[...childXml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)].map((m) => m[1].trim()));
            }
          } catch {}
        }
        return all;
      }

      return urls;
    } catch {}
  }
  return [];
}

/**
 * Fetch a URL and extract all JSON-LD blocks from the HTML.
 * Returns array of parsed schema objects, or empty array on failure.
 */
async function fetchSchemas(url) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SEO-System-Bot/1.0)' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { url, status: res.status, schemas: [], html: '' };

    const html = await res.text();

    // Extract all <script type="application/ld+json"> blocks
    const matches = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
    const schemas = [];

    for (const match of matches) {
      try {
        const parsed = JSON.parse(match[1].trim());
        // Handle both single objects and @graph arrays
        if (Array.isArray(parsed)) {
          schemas.push(...parsed);
        } else if (parsed['@graph']) {
          schemas.push(...parsed['@graph']);
        } else {
          schemas.push(parsed);
        }
      } catch {
        // Invalid JSON-LD ; note it but don't crash
      }
    }

    return { url, status: res.status, schemas, html };
  } catch {
    return { url, status: 0, schemas: [], html: '' };
  }
}

/**
 * Extract the @type value(s) from a schema object, normalising to an array.
 */
function getTypes(schemaObj) {
  const raw = schemaObj['@type'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

/**
 * Run the full schema audit for a client domain.
 *
 * @param {object} clientConfig - from clients.js
 * @returns {object} schemaAudit
 */
export async function runSchemaAudit(clientConfig) {
  const baseUrl = `https://${clientConfig.domain}`;

  // Prefer sitemap-driven URL list so the audit reflects the whole indexable site,
  // not just a hardcoded handful of paths. Fall back to common paths if no sitemap.
  const sitemapUrls = await fetchSitemapUrls(baseUrl);
  const urlsToCheck = sitemapUrls.length
    ? sitemapUrls.slice(0, MAX_SCHEMA_URLS)
    : FALLBACK_PATHS.map((p) => `${baseUrl}${p}`);

  // Fetch all target pages in parallel (batched to avoid hammering the origin)
  const results = [];
  const batchSize = 8;
  for (let i = 0; i < urlsToCheck.length; i += batchSize) {
    const batch = urlsToCheck.slice(i, i + batchSize);
    const batchResults = await Promise.all(batch.map((url) => fetchSchemas(url)));
    results.push(...batchResults);
  }

  // Only keep pages that responded (status > 0 and not 404)
  const livePages = results.filter((r) => r.status > 0 && r.status !== 404);

  // Collect all schema types found across the whole site
  const allTypesFound = new Set();
  const pageAudit = livePages.map((page) => {
    const typesOnPage = [];
    for (const schema of page.schemas) {
      getTypes(schema).forEach((t) => {
        typesOnPage.push(t);
        allTypesFound.add(t);
      });
    }
    return {
      url: page.url,
      schemaCount: page.schemas.length,
      types: typesOnPage,
      hasSchema: page.schemas.length > 0,
    };
  });

  // Detect content signals ; only recommend content-conditional schemas when
  // the site actually has content that the schema type applies to.
  const pagePaths = livePages.map((p) => {
    try { return new URL(p.url).pathname; } catch { return p.url; }
  });
  const contentSignals = detectContentSignals(livePages, pagePaths);

  const isRelevant = (rec) => {
    if (rec.universal) return true;
    if (!rec.contentSignal) return true;
    return contentSignals[rec.contentSignal] === true;
  };

  // Identify missing recommended schemas (only those relevant to this site)
  const missingSchemas = ALL_RECOMMENDED
    .filter((rec) => !allTypesFound.has(rec.type))
    .filter(isRelevant);

  // Separate by priority
  const missingCritical = missingSchemas.filter((s) =>
    SCHEMA_PRIORITY.critical.some((c) => c.type === s.type)
  );
  const missingHigh = missingSchemas.filter((s) =>
    SCHEMA_PRIORITY.high.some((h) => h.type === s.type)
  );
  const missingMedium = missingSchemas.filter((s) =>
    SCHEMA_PRIORITY.medium.some((m) => m.type === s.type)
  );

  // Content-conditional schemas that ARE relevant but ARE missing ; these
  // are the most actionable recommendations because the content signal proves
  // there's existing content that would benefit from the markup right now.
  const relevantMissingContentSchemas = missingSchemas.filter((s) => {
    const full = ALL_RECOMMENDED.find((r) => r.type === s.type);
    return full && !full.universal && contentSignals[full.contentSignal];
  });

  // Pages with no schema at all
  const pagesWithoutSchema = pageAudit.filter((p) => !p.hasSchema);

  // FAQPage specifically ; highest AI impact
  const hasFAQSchema = allTypesFound.has('FAQPage');

  // Organization or LocalBusiness ; brand entity
  const hasBrandEntity = allTypesFound.has('Organization') || allTypesFound.has('LocalBusiness');

  // E-E-A-T signals
  const hasAuthorSchema = allTypesFound.has('Person');
  const hasReviewSchema = allTypesFound.has('Review') || allTypesFound.has('AggregateRating');

  // Overall score (0-100) is computed ONLY over relevant types ; a site with
  // no videos shouldn't be penalized for missing VideoObject schema.
  const relevantTypes = ALL_RECOMMENDED.filter(isRelevant);
  const foundRelevant = relevantTypes.filter((r) => allTypesFound.has(r.type)).length;
  const schemaScore = relevantTypes.length > 0
    ? Math.round((foundRelevant / relevantTypes.length) * 100)
    : 100;

  return {
    schemaScore,
    typesFound: [...allTypesFound].sort(),
    missingCritical: missingCritical.map((s) => ({ type: s.type, reason: s.reason })),
    missingHigh:     missingHigh.map((s)     => ({ type: s.type, reason: s.reason })),
    missingMedium:   missingMedium.map((s)   => ({ type: s.type, reason: s.reason })),
    // Content-conditional types that SHOULD be on this site (content exists)
    // but ARE missing. These are the most actionable for the monthly report.
    relevantMissingContentSchemas: relevantMissingContentSchemas.map((s) => ({ type: s.type, reason: s.reason })),
    contentSignals,
    hasFAQSchema,
    hasBrandEntity,
    hasAuthorSchema,
    hasReviewSchema,
    hasSpeakableSchema: allTypesFound.has('SpeakableSpecification'),
    hasBreadcrumbSchema: allTypesFound.has('BreadcrumbList'),
    pagesChecked: livePages.length,
    pagesWithSchema: pageAudit.filter((p) => p.hasSchema).length,
    pagesWithoutSchema: pagesWithoutSchema.map((p) => p.url),
    pageBreakdown: pageAudit,
  };
}
