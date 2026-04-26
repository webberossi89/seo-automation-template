/**
 * lib/structured-answers.js
 * Detects content formatting patterns that AI answer engines (Google AI
 * Overviews, ChatGPT, Perplexity, Bing Copilot) preferentially extract from
 * when generating answers with citations.
 *
 * A page that hides its answer 5 paragraphs deep under marketing copy loses
 * to a competitor that opens with a direct 60-word answer. Pages formatted
 * as a question with a clear direct answer, a definition list, or a steps
 * list get cited far more often than narrative prose ; even when the prose
 * is better.
 *
 * This module samples up to 10 content pages and checks for:
 *   - Direct-answer opener (first paragraph is 40-160 words and sits before
 *     any marketing fluff)
 *   - Definition blocks (<dl> or "X is Y" patterns)
 *   - Numbered/ordered steps (<ol> with >= 3 items)
 *   - Comparison tables (<table> with >= 2 columns)
 *   - Question-format headings (<h1>/<h2> matching What/How/Why/When patterns)
 *   - FAQ blocks (H3 question followed by short paragraph)
 *
 * Per-page score + site aggregate feed the analysis prompt, producing tasks
 * to restructure content with poor AI formatting.
 */

const USER_AGENT = 'Mozilla/5.0 (compatible; SEO-System-Bot/1.0)';
const FETCH_TIMEOUT_MS = 10000;
const MAX_PAGES_SAMPLED = 10;

const QUESTION_OPENERS = /^(what|how|why|when|where|which|who|is|are|can|should|do|does|will)\b/i;

async function fetchHtml(url) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: 'follow',
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

function stripTags(html) {
  return html.replace(/<script[\s\S]*?<\/script>/gi, '')
             .replace(/<style[\s\S]*?<\/style>/gi, '')
             .replace(/<[^>]+>/g, ' ')
             .replace(/\s+/g, ' ')
             .trim();
}

function wordCount(text) {
  return text.split(/\s+/).filter(Boolean).length;
}

/**
 * Extract the first substantive paragraph from the page body ; the "answer
 * slot" that AI engines extract from. Heuristic: find the first <p> inside
 * <article>/<main>/body content area, skip nav/header/hero, require the
 * word count to be between 15 and 250 (real prose, not a heading).
 */
function extractAnswerSlot(html) {
  // Prefer content inside <article> / <main>
  const containerMatch = html.match(/<(article|main)\b[^>]*>([\s\S]*?)<\/\1>/i);
  const body = containerMatch ? containerMatch[2] : html;

  // Find paragraphs with reasonable length
  const paragraphs = [...body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)];
  for (const p of paragraphs) {
    const text = stripTags(p[1]);
    const wc = wordCount(text);
    if (wc >= 15 && wc <= 250) {
      return { text, wordCount: wc };
    }
  }
  return null;
}

/**
 * Per-page structured-answer audit.
 */
function auditPage(url, html) {
  if (!html) return { url, ok: false };

  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() || '';
  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const h1 = h1Match ? stripTags(h1Match[1]) : '';

  const answerSlot = extractAnswerSlot(html);
  const answerSlotIsDirect = answerSlot && answerSlot.wordCount >= 40 && answerSlot.wordCount <= 160;

  // TL;DR / direct-answer opener detection beyond word count alone.
  // Flags when the first paragraph opens with a definitional or
  // imperative answer rather than marketing fluff.
  const fluffyOpeners = /^(in (today's|the world|an increasingly)|welcome to|as a business|let['']s face it|you might|in this (article|post|guide)|ever wondered)/i;
  const definitional = /^\w+(\w| )+\s+is\s+(a|an|the|\w+)/i;
  const answerFirstSentence = answerSlot?.text?.split(/(?<=\.)\s+/)[0] || '';
  const openerIsDirect = answerSlot
    && !fluffyOpeners.test(answerFirstSentence)
    && (definitional.test(answerFirstSentence)
        || answerFirstSentence.length < 180); // crisp first sentence = likely a real answer

  const hasDefinitionList = /<dl\b/.test(html);
  const orderedListItems = [...html.matchAll(/<ol\b[^>]*>([\s\S]*?)<\/ol>/gi)]
    .map((m) => [...m[1].matchAll(/<li\b/gi)].length)
    .filter((n) => n >= 3);
  const hasStepsList = orderedListItems.length > 0;

  const tables = [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)];
  const comparisonTables = tables.filter((t) => {
    // Require >=2 columns in a header row ; actual comparison, not layout
    const headerRow = t[1].match(/<tr\b[^>]*>([\s\S]*?)<\/tr>/i);
    if (!headerRow) return false;
    const headers = [...headerRow[1].matchAll(/<t[hd]\b/gi)].length;
    return headers >= 2;
  });
  const hasComparisonTable = comparisonTables.length > 0;

  const h1IsQuestion = QUESTION_OPENERS.test(h1);
  const titleIsQuestion = QUESTION_OPENERS.test(title);

  // FAQ block: <h3> question followed by a short paragraph (< 80 words)
  const h3Matches = [...html.matchAll(/<h3[^>]*>([\s\S]*?)<\/h3>\s*<p[^>]*>([\s\S]*?)<\/p>/gi)];
  const faqPairs = h3Matches.filter((m) => {
    const q = stripTags(m[1]);
    const a = stripTags(m[2]);
    return QUESTION_OPENERS.test(q) && wordCount(a) < 80;
  });
  const faqBlockCount = faqPairs.length;

  const signals = {
    answerSlotIsDirect:   !!answerSlotIsDirect,
    openerIsDirect:       !!openerIsDirect,
    hasDefinitionList,
    hasStepsList,
    hasComparisonTable,
    h1IsQuestion:         !!h1IsQuestion,
    titleIsQuestion:      !!titleIsQuestion,
    faqBlockCount,
  };

  const signalsHit = Object.values(signals).filter((v) => v === true || v > 0).length;
  // Signals now count out of 8 (added openerIsDirect). Thresholds adjusted
  // so the distribution stays meaningful.
  const grade = signalsHit >= 5 ? 'excellent'
              : signalsHit >= 3 ? 'good'
              : signalsHit >= 1 ? 'weak'
              : 'poor';

  return {
    url,
    ok: true,
    title,
    h1,
    signals,
    answerSlotWordCount: answerSlot?.wordCount || 0,
    signalsHit,
    grade,
  };
}

/**
 * Run the structured-answer audit across a sample of content pages.
 *
 * @param {Array<string>} contentUrls - blog post URLs ideally
 * @returns {object} structuredAnswersReport
 */
export async function auditStructuredAnswers(contentUrls) {
  const urls = contentUrls.slice(0, MAX_PAGES_SAMPLED);
  const results = [];
  for (const url of urls) {
    const html = await fetchHtml(url);
    results.push(auditPage(url, html));
  }

  const okPages = results.filter((r) => r.ok);
  if (okPages.length === 0) {
    return { pagesAudited: 0, grades: {}, averageSignalsHit: 0, pages: [] };
  }

  const grades = okPages.reduce((m, r) => { m[r.grade] = (m[r.grade] || 0) + 1; return m; }, {});
  const averageSignalsHit = okPages.reduce((s, r) => s + r.signalsHit, 0) / okPages.length;

  // Identify pages that would benefit most from restructuring
  const worstPerformers = okPages
    .filter((r) => r.grade === 'poor' || r.grade === 'weak')
    .sort((a, b) => a.signalsHit - b.signalsHit)
    .slice(0, 5);

  // Aggregate missing signals across all pages ; gives Claude a site-wide fix list
  const siteMissing = {
    directAnswerOpener: okPages.filter((r) => !r.signals.answerSlotIsDirect).length,
    tldrLead:           okPages.filter((r) => !r.signals.openerIsDirect).length,
    definitionList:     okPages.filter((r) => !r.signals.hasDefinitionList).length,
    stepsList:          okPages.filter((r) => !r.signals.hasStepsList).length,
    comparisonTable:    okPages.filter((r) => !r.signals.hasComparisonTable).length,
    questionHeading:    okPages.filter((r) => !r.signals.h1IsQuestion && !r.signals.titleIsQuestion).length,
    faqBlocks:          okPages.filter((r) => r.signals.faqBlockCount === 0).length,
  };

  return {
    generatedAt: new Date().toISOString(),
    pagesAudited: okPages.length,
    grades,
    averageSignalsHit: Math.round(averageSignalsHit * 10) / 10,
    siteMissing,
    worstPerformers: worstPerformers.map((r) => ({
      url: r.url,
      grade: r.grade,
      signalsHit: r.signalsHit,
      missing: Object.entries(r.signals).filter(([, v]) => v === false || v === 0).map(([k]) => k),
    })),
    pages: okPages,
  };
}

/**
 * Format the report for the Claude analysis prompt.
 */
export function formatStructuredAnswersForPrompt(report) {
  if (!report || !report.pagesAudited) return '\nStructured answer audit: no data (no content URLs sampled).\n';
  const lines = [
    '',
    'Structured Answer Formatting (AI Overview extractability):',
    `  Pages audited: ${report.pagesAudited}  |  Avg signals per page: ${report.averageSignalsHit}/8`,
    `  Grade distribution: ${Object.entries(report.grades).map(([k, v]) => `${k}: ${v}`).join(', ')}`,
    `  Missing signals site-wide:`,
    `    - Direct-answer opener (first paragraph 40-160 words): missing on ${report.siteMissing.directAnswerOpener} page(s)`,
    `    - TL;DR-style opener (non-fluffy first sentence): missing on ${report.siteMissing.tldrLead} page(s)`,
    `    - FAQ Q&A blocks: missing on ${report.siteMissing.faqBlocks} page(s)`,
    `    - Definition lists: missing on ${report.siteMissing.definitionList} page(s)`,
    `    - Numbered steps list: missing on ${report.siteMissing.stepsList} page(s)`,
    `    - Comparison tables: missing on ${report.siteMissing.comparisonTable} page(s)`,
    `    - Question-format headings: missing on ${report.siteMissing.questionHeading} page(s)`,
  ];
  if (report.worstPerformers.length) {
    lines.push(`  Worst-performing pages (most missing signals):`);
    for (const p of report.worstPerformers) {
      const urlPath = (() => { try { return new URL(p.url).pathname; } catch { return p.url; } })();
      lines.push(`    - ${urlPath} [${p.grade}, ${p.signalsHit} hit]: missing ${p.missing.slice(0, 3).join(', ')}`);
    }
  }
  return lines.join('\n');
}
