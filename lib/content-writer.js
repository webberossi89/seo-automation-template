/**
 * lib/content-writer.js
 * Claude-powered content generation for WordPress and Next.js implementation.
 *
 * Generates:
 *   - Full articles from content calendar entries
 *   - Optimised SEO meta (title + description) for existing pages
 *   - JSON-LD schema markup for missing schema types
 *   - Refreshed versions of existing articles
 *
 * Writing guides are injected into every article/refresh prompt:
 *   - Global guide: config/writing-guide.md ; style defaults for all clients
 *   - Per-client:   clientConfig.writingGuide ; voice, audience, CTAs, brand rules
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { askClaude } from './claude.js';
dotenv.config({ override: true });

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load global writing guide once at startup
let _globalGuide = null;
function loadGlobalGuide() {
  if (_globalGuide !== null) return _globalGuide;
  const guidePath = path.join(__dirname, '../config/writing-guide.md');
  _globalGuide = fs.existsSync(guidePath) ? fs.readFileSync(guidePath, 'utf8').trim() : '';
  return _globalGuide;
}

/**
 * Build the writing instructions block to inject into every content prompt.
 * Merges global guide + per-client guide.
 */
function buildWritingGuide(clientConfig) {
  const global = loadGlobalGuide();
  const perClient = clientConfig.writingGuide?.trim() || '';

  const parts = [];
  if (global) parts.push(`## Global Writing Standards\n${global}`);
  if (perClient) parts.push(`## Client-Specific Instructions (${clientConfig.name})\n${perClient}`);

  if (!parts.length) return '';
  return `\n\n---\n## Writing Guide\n${parts.join('\n\n')}\n---`;
}

async function ask(prompt, maxTokens = 4096, timeoutMs = 180_000) {
  const timeout = new Promise((_, reject) =>
    setTimeout(() => reject(new Error(`Content generation timed out after ${timeoutMs / 1000}s`)), timeoutMs)
  );
  // Use Sonnet 4.6 for content generation (better at long-form) via the
  // shared claude.js wrapper so cost + retries are consistent with analysis.
  const request = askClaude(prompt, {
    model: 'claude-sonnet-4-6',
    maxTokens,
    label: 'content-writer',
  });
  return Promise.race([request, timeout]);
}

function parseJSON(raw) {
  return JSON.parse(raw.replace(/```json\n?|```/g, '').trim());
}

/**
 * Parse a response that uses delimited format:
 *   <meta>{...JSON with scalar fields...}</meta>
 *   <article_content>...raw HTML...</article_content>
 * Falls back to plain JSON if delimiters are absent.
 */
function parseDelimited(raw, contentTag = 'article_content') {
  const metaMatch = raw.match(/<meta>([\s\S]*?)<\/meta>/);
  const contentMatch = raw.match(new RegExp(`<${contentTag}>([\\s\\S]*?)<\\/${contentTag}>`));

  if (metaMatch && contentMatch) {
    const meta = JSON.parse(metaMatch[1].trim());
    meta.content = contentMatch[1].trim();
    return meta;
  }

  // Fallback: plain JSON (handles simple cases like writeMeta)
  return parseJSON(raw);
}

/**
 * Write a complete, publish-ready article from a content calendar entry.
 *
 * Returns:
 *   seoTitle       - 50-60 char SEO title
 *   metaDescription - 150-160 char meta description
 *   h1             - On-page H1 heading
 *   focusKeyphrase - Primary keyword
 *   suggestedSlug  - URL slug
 *   content        - Full article body as HTML
 *   faqItems       - Array of { question, answer } if aiFormat is 'faq'
 */
export async function writeArticle(clientConfig, calendarItem) {
  const { title, targetKeyword, contentType, aiFormat, rationale } = calendarItem;

  const formatInstructions = {
    faq: `Structure the article so the main body explains the topic, then end with a dedicated FAQ section:
<h2>Frequently Asked Questions</h2>
Follow with at least 6 question/answer pairs as <h3>Question?</h3><p>Answer paragraph.</p>
Also include a "faqItems" array in the JSON with all the FAQ questions and answers.`,
    'how-to': `Structure as a numbered step-by-step guide. Use <h2>Step 1: [Action]</h2> format for each step. Include an intro paragraph, 5-8 steps with explanatory content under each, and a summary paragraph. Also include an <ol> inside the intro listing all the steps as a quick-jump summary ; this gets extracted by AI Overviews.`,
    comparison: `Include a comparison section. Use a <table> with clear headers to compare options, products, or approaches (minimum 3 columns, minimum 4 rows). Lead with context, present the comparison, then give a clear recommendation. The table itself is the main AI-extraction asset ; make its headers precise and its cells self-contained.`,
    'what-is': `Start with a clear, direct definition in the opening paragraph (ideal for AI Overviews). Then expand on subtopics with <h2> sections. Write conversationally ; imagine answering someone's question directly. The first sentence MUST answer "what is [topic]" in under 30 words.`,
    listicle: `Structure as a numbered list article with <h2>1. [First Item]</h2>, <h2>2. [Second Item]</h2> through to 7-10 items. Each item gets 2-4 paragraphs of substantive detail (not 1-2 lines). Avoid thin-listicle patterns ; each item must deliver real insight or data. Include an intro listing all items as an <ol> for AI extraction.`,
    'data-roundup': `Structure as a collection of industry statistics, benchmarks, or data points grouped into 3-5 thematic <h2> sections. Each stat needs a source citation (link or attribution). Include a summary table near the top rolling up the headline numbers. Data roundups earn backlinks and AI citations disproportionately ; accuracy and citation discipline matter here more than voice.`,
    standard: `Write with a clear intro, 4-6 <h2> sections covering the topic thoroughly, and a concluding paragraph with a call to action.`,
  };

  const instructions = formatInstructions[aiFormat] || formatInstructions.standard;
  const isFAQ = aiFormat === 'faq';

  const writingGuide = buildWritingGuide(clientConfig);

  const faqInstruction = `\nAlso include a "faqItems" key in the <meta> JSON: an array of {"question":"...","answer":"..."} objects.${isFAQ ? ' Include all FAQ pairs from the article.' : ' Generate 4-6 FAQ pairs relevant to the article topic that a reader would naturally ask. These will be used for FAQPage schema.'}`;

  const raw = await ask(`You are a professional content writer creating a complete, publish-ready SEO article for ${clientConfig.name} (${clientConfig.domain}).

About this business: ${clientConfig.businessDescription}${writingGuide}

Article brief:
- Suggested title: "${title}"
- Primary keyword: "${targetKeyword}"
- Content type: ${contentType}
- Format: ${aiFormat}
- Why this piece: ${rationale}

Title rules:
- Use natural, direct language. Do NOT use "The Complete Guide to...", "The Ultimate Guide to...", "Everything You Need to Know About..." or any generic template-style patterns ; these sound like AI content.
- Write titles that sound like a real person explaining something useful.

Content requirements:
- Minimum 900 words of article body content
- Naturally include the primary keyword in the first 100 words, at least one H2, and the conclusion
- Include a clear call-to-action paragraph at the end

SITE-WIDE STRUCTURAL REQUIREMENTS (non-negotiable ; every article, every format):
1. TL;DR OPENER ; the VERY FIRST paragraph must be a direct, 40-120 word summary that answers the article's main question without fluff. No "In today's competitive landscape..." intros. Lead with the answer. AI Overviews and Perplexity extract from this slot.
2. FAQ BLOCK AT THE END ; every article ends with <h2>Frequently Asked Questions</h2> followed by 4-6 <h3>Question?</h3><p>Answer</p> pairs (short answers, 40-80 words each). These pairs also go into the faqItems array for FAQPage schema.
3. AT LEAST ONE STRUCTURED ELEMENT in the body ; a numbered list, comparison table, or definition list. This gets extracted as a rich result and AI citation.

FORMAT-SPECIFIC GUIDANCE for this article (${aiFormat}):
- ${instructions}

Return your response in EXACTLY this format ; two sections, nothing else:

<meta>
{"seoTitle":"SEO-optimised page title (50-60 chars, includes keyword)","metaDescription":"Compelling meta description (150-160 chars, benefit-driven, ends with soft CTA)","h1":"On-page H1 heading","focusKeyphrase":"${targetKeyword}","suggestedSlug":"url-friendly-slug-no-special-chars","faqItems":[{"question":"Question text?","answer":"Answer paragraph text."}]}
</meta>

<article_content>
Full article body as valid HTML. Use <h2> and <h3> headings, <p> paragraphs, <ul>/<li> lists. No <html>/<head>/<body> wrapper tags.${faqInstruction}
</article_content>`, 8000);

  return parseDelimited(raw, 'article_content');
}

/**
 * Generate optimised AIOSEO title + description for an existing page.
 * Used for quick-win pages that rank in positions 5-20 but have low CTR.
 *
 * Returns: { seoTitle, metaDescription }
 */
export async function writeMeta(clientConfig, pageUrl, primaryKeyword, currentPosition, impressions) {
  const raw = await ask(`You are an SEO specialist writing optimised meta tags to improve click-through rate.

Business: ${clientConfig.name} (${clientConfig.domain})
About: ${clientConfig.businessDescription}

Page: ${pageUrl}
Primary keyword: "${primaryKeyword}"
Current ranking position: ${currentPosition?.toFixed(1)}
Monthly impressions: ${impressions}

This page ranks in position ${currentPosition?.toFixed(1)} ; it's showing up in search results but not getting enough clicks. Write a title and description that are more compelling, benefit-driven, and click-worthy while staying accurate to what the page likely covers.

Return ONLY valid JSON:
{
  "seoTitle": "Optimised title (50-60 characters, includes keyword, specific and benefit-driven)",
  "metaDescription": "Optimised description (150-160 characters, addresses the searcher's goal, includes keyword, ends with a soft action prompt like 'Learn more' or 'See how')"
}`);

  return parseJSON(raw);
}

/**
 * Refresh an existing article that is declining or stale.
 *
 * Receives the current article HTML, context about its performance,
 * and returns an improved version that updates stats, deepens thin sections,
 * adds FAQ content for AI visibility, and sharpens the CTA.
 *
 * Returns: { h1, seoTitle, metaDescription, content }
 */
export async function refreshArticle(clientConfig, currentContent, refreshContext) {
  const {
    url,
    currentPosition,
    priorPosition,
    impressions,
    ctr,
    ageMonths,
    declineReasons = [],
  } = refreshContext;

  const currentYear = new Date().getFullYear();
  const positionNote = priorPosition
    ? `It has dropped from position ${priorPosition.toFixed(1)} to ${currentPosition.toFixed(1)} over the past month.`
    : `It currently ranks at position ${currentPosition.toFixed(1)}.`;

  const writingGuide = buildWritingGuide(clientConfig);

  const raw = await ask(`You are refreshing an existing SEO article for ${clientConfig.name} (${clientConfig.domain}).

About this business: ${clientConfig.businessDescription}${writingGuide}

Article URL: ${url}
${positionNote}
Monthly impressions: ${impressions} | CTR: ${(ctr * 100).toFixed(1)}%
Approximate age: ${ageMonths} months
${declineReasons.length ? `Issues: ${declineReasons.join('; ')}` : ''}

Current article content:
${currentContent}

Your task ; this is a refresh, not a full rewrite:
1. Update any statistics, figures, or year references that are outdated (current year: ${currentYear})
2. Replace the introduction with a TL;DR OPENER ; the first paragraph must be 40-120 words answering the article's main question directly. No "In today's landscape..." fluff. Lead with the answer. AI Overviews extract from this slot.
3. Deepen any thin sections ; add concrete examples, data points, or practical advice
4. ENSURE an FAQ section at the end (minimum 5 Q&A pairs) ; this improves AI visibility in LLMs and Google AI Overviews
5. ENSURE at least one structured element in the body ; numbered list, comparison table, or definition list (if one doesn't exist, add one)
6. Sharpen the call-to-action ; make it specific to ${clientConfig.name}
7. Improve headings if they're vague ; H2s should be specific and keyword-rich; prefer question-format H2s ("What is X?", "How does Y work?") when natural
8. Keep the slug, core topic, and overall structure intact
9. Target length: at least as long as current, ideally 15-25% longer with more depth

Return your response in EXACTLY this format ; two sections, nothing else:

<meta>
{"h1":"Updated H1 heading","seoTitle":"Updated SEO title (50-60 chars, keyword-forward)","metaDescription":"Updated meta description (150-160 chars, benefit-driven, includes keyword)"}
</meta>

<article_content>
Full refreshed article body as valid HTML. Use <h2>/<h3> headings, <p> paragraphs, <ul>/<li> lists. No outer wrapper tags.
</article_content>`, 10000);

  return parseDelimited(raw, 'article_content');
}

/**
 * Generate valid JSON-LD structured data for a specific schema type.
 * Used to fill gaps identified in the schema audit.
 *
 * Returns: parsed JSON-LD object (not a string, not wrapped in <script> tags)
 */
export async function writeSchema(clientConfig, schemaType, targetPageUrl) {
  const typeInstructions = {
    Organization: `Include: @type "Organization", name, url, description (2-3 sentences), logo.url (${clientConfig.domain}/logo.png as placeholder), and contactPoint with contactType "customer service".`,
    LocalBusiness: `Use @type "LocalBusiness" (or a more specific subtype if applicable, like "HomeAndConstructionBusiness"). Include: name, url, description, address with addressCountry, telephone placeholder, and areaServed.`,
    WebSite: `Include: @type "WebSite", name, url, and potentialAction of type "SearchAction" for sitelinks search box.`,
    FAQPage: `Include: @type "FAQPage" and mainEntity array with at least 6 realistic Question/Answer pairs directly relevant to the business's services and what customers ask most.`,
    Service: `Include: @type "Service", name, description, provider (the business), areaServed, and serviceType.`,
    Article: `Include: @type "Article", headline, description, author (the business), publisher, and datePublished (use today's date).`,
    HowTo: `Include: @type "HowTo", name, description, and step array with at least 5 HowToStep objects relevant to a common process in this business.`,
    BreadcrumbList: `Include: @type "BreadcrumbList" with itemListElement for the main site sections (Home, Services, Blog, Contact).`,
    Person: `Include: @type "Person" for the business owner/author, with name (infer from business name if needed), jobTitle, and worksFor referencing the business.`,
  };

  const instructions = typeInstructions[schemaType] ||
    `Generate a complete and valid ${schemaType} schema with all commonly recommended properties filled in.`;

  const raw = await ask(`Generate complete, valid JSON-LD structured data for the following:

Business: ${clientConfig.name}
Domain: https://${clientConfig.domain}
About: ${clientConfig.businessDescription}
Target page: ${targetPageUrl}
Schema type: ${schemaType}

Requirements:
- Use @context "https://schema.org"
- ${instructions}
- Fill in real, specific values based on the business description ; never use "[placeholder]" text
- If you don't know a specific value (like phone number), omit that property entirely rather than using a placeholder
- Return ONLY the JSON-LD object ; no <script> tags, no markdown, no explanation`);

  // Strip any accidental script tags or code fences
  const cleaned = raw
    .replace(/<\/?script[^>]*>/gi, '')
    .replace(/```json\n?|```/g, '')
    .trim();

  return JSON.parse(cleaned);
}
