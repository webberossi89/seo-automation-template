/**
 * scripts/03-crawl-technical.js
 * Run DataForSEO technical site crawl for all active clients.
 * Saves to data/{id}/{month}/crawl.json.
 *
 * Note: This is pay-per-use. It polls until crawl completes (~2-5 min per client).
 * Usage: node scripts/03-crawl-technical.js [YYYY-MM]
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { runTechnicalCrawl } from '../lib/dataforseo.js';
import { runSchemaAudit } from '../lib/schema.js';
import { runTechnicalAudit } from '../lib/technical-audit.js';
import { analyzeInternalLinks } from '../lib/internal-linking.js';
import { auditPageSpeed } from '../lib/page-speed.js';
import { runEEATAudit } from '../lib/eeat-audit.js';
import { auditLlmsTxt } from '../lib/llms-txt.js';
import { auditStructuredAnswers } from '../lib/structured-answers.js';
import { getCurrentMonthLabel } from '../lib/utils.js';
import { clients } from '../config/clients.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const monthLabel = process.argv[2] || getCurrentMonthLabel();

async function run() {
  console.log(`\nRunning technical crawls ; ${monthLabel}\n`);

  const active = clients.filter((c) => c.active !== false && c.mode !== 'manual' && (!process.env.CLIENT_ID || c.id === process.env.CLIENT_ID));

  for (const client of active) {
    try {
      console.log(`  ${client.name} (${client.domain})`);
      const [crawlData, schemaAudit, technicalAudit] = await Promise.all([
        runTechnicalCrawl(client),
        runSchemaAudit(client),
        runTechnicalAudit(client),
      ]);

      // Derive internal-linking graph from technical audit's per-page anchorHrefs
      // (no extra HTTP calls ; same data, new analysis).
      const baseUrl = `https://www.${client.domain.replace(/^www\./, '')}`;
      const internalLinking = analyzeInternalLinks(technicalAudit.pageAudits || [], baseUrl);

      // Drop the raw pageAudits from the saved file ; the graph summary is the
      // useful output, the raw data is large and only needed in-memory.
      const { pageAudits, ...techAuditSerializable } = technicalAudit;

      // Core Web Vitals ; pick the homepage + up to 5 top pages from GSC
      // (falls back to first sitemap URLs if no GSC data yet). Failures here
      // don't block the rest of the crawl.
      let pageSpeed = null;
      try {
        const baseUrlForPSI = `https://www.${client.domain.replace(/^www\./, '')}`;
        const targetUrls = [baseUrlForPSI, ...(pageAudits || []).slice(1, 6).map((p) => p.finalUrl || p.url)];
        pageSpeed = await auditPageSpeed(targetUrls);
      } catch (err) {
        console.warn(`    ⚠ PageSpeed Insights failed: ${err.message}`);
      }

      // E-E-A-T audit ; reuses sitemap URLs already pulled so articles are sampled from real content
      let eeat = null;
      try {
        const sitemapUrls = (pageAudits || []).map((p) => p.finalUrl || p.url);
        eeat = await runEEATAudit(client, { sitemapUrls });
      } catch (err) {
        console.warn(`    ⚠ E-E-A-T audit failed: ${err.message}`);
      }

      // llms.txt audit ; checks for presence + validates structure per llmstxt.org.
      // Single GET, cheap. Failure doesn't block the crawl.
      let llmsTxt = null;
      try {
        llmsTxt = await auditLlmsTxt(client);
      } catch (err) {
        console.warn(`    ⚠ llms.txt audit failed: ${err.message}`);
      }

      // Structured-answer audit ; samples up to 10 content pages and checks
      // for AI Overview-extractable formatting (direct-answer opener, FAQ
      // blocks, tables, steps lists, question-format headings).
      let structuredAnswers = null;
      try {
        const blogPath = client.nextjs?.blogDir || 'blog';
        const contentUrls = (pageAudits || [])
          .map((p) => p.finalUrl || p.url)
          .filter((u) => u && u.includes(`/${blogPath}/`));
        structuredAnswers = await auditStructuredAnswers(contentUrls);
      } catch (err) {
        console.warn(`    ⚠ Structured-answers audit failed: ${err.message}`);
      }

      const data = { ...crawlData, schemaAudit, technicalAudit: techAuditSerializable, internalLinking, pageSpeed, eeat, llmsTxt, structuredAnswers };

      const outDir = path.join(__dirname, `../data/${client.id}/${monthLabel}`);
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'crawl.json'), JSON.stringify(data, null, 2));

      const s = data.crawlSummary;
      const sa = schemaAudit;
      const ta = technicalAudit;
      console.log(
        `    ✓ ${s.crawledPages} pages | ${s.brokenCount} broken | ${s.missingMetaCount} missing meta | ${s.thinContentCount} thin content`,
      );
      console.log(
        `    Schema: ${sa.typesFound.length} types found | score ${sa.schemaScore}/100 | FAQ: ${sa.hasFAQSchema ? '✓' : '✗'} | Brand entity: ${sa.hasBrandEntity ? '✓' : '✗'}`,
      );
      console.log(
        `    Sitemap audit: ${ta.pagesAudited} pages | ${ta.summary.errorCount} errors | ${ta.summary.warningCount} warnings | ${ta.summary.noticeCount} notices | ${ta.sitemapRedirectCount} redirects in sitemap`,
      );
      console.log(
        `    Internal linking: ${internalLinking.orphans.length} orphan(s) | ${internalLinking.thinlyLinked.length} thinly-linked | ${internalLinking.navLinksFiltered} nav-pattern links filtered`,
      );
      if (pageSpeed) {
        console.log(
          `    Core Web Vitals: ${pageSpeed.urlsAudited} URLs audited | avg mobile ${pageSpeed.avgMobileScore}/100 | ${pageSpeed.urlsFailingMobileCWV} URL(s) with poor CWV`,
        );
      }
      if (eeat) {
        console.log(
          `    E-E-A-T: score ${eeat.score}/100 | ${eeat.issues.length} issue(s) | ${eeat.sampleArticleCount} articles sampled`,
        );
      }
      if (llmsTxt) {
        const status = llmsTxt.present
          ? (llmsTxt.validation?.valid ? 'present + valid' : `present but ${llmsTxt.validation.issues.join(', ')}`)
          : `MISSING (${llmsTxt.status})`;
        console.log(`    llms.txt: ${status}`);
      }
      if (structuredAnswers && structuredAnswers.pagesAudited > 0) {
        const grades = Object.entries(structuredAnswers.grades).map(([g, n]) => `${n} ${g}`).join(', ');
        console.log(`    Structured answers: ${structuredAnswers.pagesAudited} pages sampled ; ${grades}`);
      }
    } catch (err) {
      console.error(`    ✗ ${err.message}`);
    }
  }

  console.log('\nDone.');
}

run();
