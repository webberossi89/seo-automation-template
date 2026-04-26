/**
 * scripts/03b-fetch-content.js
 * Scrape key pages of each client's site and extract content for AI analysis.
 * Reads top pages from gsc.json (already pulled), always includes homepage.
 * Saves to data/{id}/{month}/content.json
 *
 * Usage: node scripts/03b-fetch-content.js [YYYY-MM]
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer';
import { getCurrentMonthLabel } from '../lib/utils.js';
import { clients } from '../config/clients.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const monthLabel = process.argv[2] || getCurrentMonthLabel();
const MAX_PAGES = 8;

async function scrapePage(browser, url) {
  const page = await browser.newPage();
  try {
    await page.setUserAgent('Mozilla/5.0 (compatible; SEO-Bot/1.0)');
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });

    const data = await page.evaluate(() => {
      const getText = (sel) => document.querySelector(sel)?.textContent?.trim() || '';
      const getMeta = (name) =>
        document.querySelector(`meta[name="${name}"]`)?.getAttribute('content')?.trim() ||
        document.querySelector(`meta[property="${name}"]`)?.getAttribute('content')?.trim() || '';

      const h2s = Array.from(document.querySelectorAll('h2')).slice(0, 6).map((el) => el.textContent.trim());

      // Extract body text ; strip nav/footer/scripts, take first ~600 chars
      const clone = document.body.cloneNode(true);
      clone.querySelectorAll('nav, footer, script, style, noscript, header').forEach((el) => el.remove());
      const bodyText = clone.textContent.replace(/\s+/g, ' ').trim().slice(0, 600);

      return {
        title: document.title?.trim() || '',
        metaDescription: getMeta('description') || getMeta('og:description'),
        h1: getText('h1'),
        h2s,
        bodyText,
      };
    });

    return { url, ...data, error: null };
  } catch (err) {
    return { url, error: err.message };
  } finally {
    await page.close();
  }
}

async function run() {
  console.log(`\nFetching site content ; ${monthLabel}\n`);

  const active = clients.filter(
    (c) => c.active !== false && c.mode !== 'manual' && (!process.env.CLIENT_ID || c.id === process.env.CLIENT_ID),
  );

  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });

  try {
    for (const client of active) {
      try {
        const dataDir = path.join(__dirname, `../data/${client.id}/${monthLabel}`);
        const scheme = client.gscProperty.startsWith('sc-domain:') ? 'https' : '';
        const baseUrl = client.gscProperty.startsWith('sc-domain:')
          ? `https://${client.domain}`
          : client.gscProperty.replace(/\/$/, '');

        // Collect URLs: homepage + top GSC pages
        const urls = new Set([baseUrl + '/']);
        const gscPath = path.join(dataDir, 'gsc.json');
        if (fs.existsSync(gscPath)) {
          const gsc = JSON.parse(fs.readFileSync(gscPath, 'utf8'));
          for (const row of (gsc.current?.topPages || []).slice(0, MAX_PAGES - 1)) {
            const pageUrl = row.keys?.[0];
            if (pageUrl) urls.add(pageUrl);
          }
        }

        console.log(`  ${client.name} ; scraping ${urls.size} pages...`);
        const pages = [];
        for (const url of urls) {
          const result = await scrapePage(browser, url);
          if (result.error) {
            console.log(`    ⚠ ${url} ; ${result.error}`);
          } else {
            console.log(`    ✓ ${url}`);
          }
          pages.push(result);
        }

        fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(path.join(dataDir, 'content.json'), JSON.stringify({ pages }, null, 2));
        console.log(`    Saved content.json (${pages.length} pages)`);
      } catch (err) {
        console.error(`  ✗ ${client.name}: ${err.message}`);
      }
    }
  } finally {
    await browser.close();
  }

  console.log('\nDone.');
}

run();
