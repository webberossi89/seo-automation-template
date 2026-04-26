/**
 * config/clients.js
 * All client definitions for the SEO automation system.
 *
 * Each client is isolated: own config, branding, data folder, and report history.
 * Add a new client by running: node scripts/00-add-client.js
 * Or manage clients via the dashboard: node scripts/dashboard.js
 *
 * Schema:
 *   id                  - unique slug, used for data/assets folder names and filenames
 *   name                - display name in reports
 *   domain              - bare domain for Ahrefs (e.g. 'example.com')
 *   gscProperty         - GSC property identifier (sc-domain:... or https://...)
 *   serviceAccountKey   - path to GSC service account JSON key file
 *   competitors         - array of competitor domains for Ahrefs gap analysis
 *   branding            - logo path + primary/accent colors for white-label PDF
 *   reportRecipients    - client email(s); receives final approved report
 *   reviewRecipient     - your email; receives report first for approval
 *   businessDescription - 2-3 sentences: what the business does, who they serve, core services/USP.
 *                         Referenced in every AI prompt; the more detail, the better the analysis.
 *   targetKeywords      - keywords you want the site to rank for. Provided upfront at project start;
 *                         Claude supplements these monthly from competitor gaps and GSC data.
 *   moneyKeywords       - OPTIONAL. Small curated list (5 to 15) of highest-intent commercial
 *                         queries. Each entry: { keyword, city?, service? }. Triggers
 *                         scripts/02c-money-keyword-serp.js, which pulls the live top 10,
 *                         classifies winning page types, and flags architecture gaps (e.g.
 *                         "top of SERP is location pages; client has none for City X, build one").
 *                         Unlike targetKeywords, money keywords are NOT bulk-tracked; they
 *                         drive specific page-type recommendations.
 *                         "Near me" queries are allowed and still useful to track, but note
 *                         they return a non-localized SERP (APIs have no IP location context),
 *                         so they typically surface as mixed_or_authority gaps rather than
 *                         page-build recommendations. For page-build gap detection, bake the
 *                         city into the query string (e.g. "land clearing cocoa fl").
 *   ahrefsTargetCountry   - ISO 2-letter country code for Ahrefs (e.g. 'us', 'ca')
 *   locationCode          - DataForSEO location code (2840 = USA, 2124 = Canada)
 *   contentCalendarArticles  - total articles to plan per month, spread across 4 weeks (default: 8)
 *   active                - set false to skip in pipeline
 */

export const clients = [
  {
    id: 'example-client',
    name: 'Example Client',
    domain: 'example.com',
    gscProperty: 'https://example.com/',
    serviceAccountKey: './keys/gsc-service-account.json',
    competitors: [
      'competitor-one.com',
      'competitor-two.com',
      'competitor-three.com',
    ],
    branding: {
      logo: './assets/example-client/logo.png',
      primaryColor: '#000000',
      accentColor: '#ffffff',
    },
    reportRecipients: [
      'client-contact@example.com',
    ],
    reviewRecipient: 'you@your-agency.com',
    businessDescription:
      'Example Client is a [industry] business serving [region or audience]. ' +
      'They offer [core services]. Their differentiator is [USP]. ' +
      'Update this to 2-3 detailed sentences; it is referenced in every AI prompt.',
    targetKeywords: [
      'example primary keyword',
      'example secondary keyword',
      'service near city',
      'service near city alternative phrasing',
    ],
    moneyKeywords: [
      { keyword: 'service in city', city: 'City', service: 'service' },
      { keyword: 'best service city state', city: 'City', service: 'service' },
    ],
    ahrefsTargetCountry: 'us',
    locationCode: 2840,
    contentCalendarArticles: 8,
    active: true,
  },
];
