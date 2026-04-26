/**
 * lib/page-speed.js
 * Core Web Vitals + Lighthouse performance via the PageSpeed Insights API.
 *
 * The PSI API is free, rate-limited, and returns the same Lighthouse data
 * you'd see in DevTools plus the field CrUX data (Chrome User Experience
 * Report) for real-user metrics when available. Both desktop and mobile
 * strategies are run in parallel per URL.
 *
 * What we pull per URL:
 *   - Lighthouse performance score (0-100)
 *   - Core Web Vitals: LCP, INP, CLS (lab + field where available)
 *   - Top blocking issues / opportunities with estimated savings
 *
 * What we skip:
 *   - SEO / Accessibility / Best Practices Lighthouse categories ; the
 *     technical audit already covers SEO, the others are out of scope for
 *     this phase.
 *
 * Env vars:
 *   PSI_API_KEY ; optional but recommended (higher rate limit + auth).
 *                  Without it, anonymous calls work but are throttled.
 */

const PSI_BASE = 'https://www.googleapis.com/pagespeedonline/v5/runPagespeed';
const FETCH_TIMEOUT_MS = 45000; // PSI can be slow on first request
const MAX_URLS_PER_CLIENT = 6;  // keep cost bounded ; homepage + top 5 pages

// CWV thresholds per Google's 2025 guidance
const CWV_THRESHOLDS = {
  LCP: { good: 2500,  poor: 4000  }, // ms
  INP: { good: 200,   poor: 500   }, // ms (replaces FID)
  CLS: { good: 0.1,   poor: 0.25  }, // score
};

function classify(metric, value) {
  const t = CWV_THRESHOLDS[metric];
  if (!t || value == null) return 'unknown';
  if (value <= t.good) return 'good';
  if (value <= t.poor) return 'needs-improvement';
  return 'poor';
}

async function fetchWithTimeout(url, opts = {}, ms = FETCH_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function runPSI(targetUrl, strategy) {
  const url = new URL(PSI_BASE);
  url.searchParams.set('url', targetUrl);
  url.searchParams.set('strategy', strategy);
  url.searchParams.set('category', 'performance');
  if (process.env.PSI_API_KEY) url.searchParams.set('key', process.env.PSI_API_KEY);

  const res = await fetchWithTimeout(url.toString());
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`PSI ${strategy} → ${res.status}: ${text.slice(0, 200)}`);
  }
  const data = await res.json();

  const lh = data.lighthouseResult;
  const audits = lh?.audits || {};
  const score = Math.round((lh?.categories?.performance?.score ?? 0) * 100);

  // Lab-observed metrics from Lighthouse
  const lcp = audits['largest-contentful-paint']?.numericValue ?? null;
  const inp = audits['interaction-to-next-paint']?.numericValue
           ?? audits['interactive']?.numericValue
           ?? null;
  const cls = audits['cumulative-layout-shift']?.numericValue ?? null;

  // Field data (real users, last 28 days) when available
  const fieldExperience = data.loadingExperience?.metrics || {};
  const fieldLCP = fieldExperience.LARGEST_CONTENTFUL_PAINT_MS?.percentile ?? null;
  const fieldINP = fieldExperience.INTERACTION_TO_NEXT_PAINT?.percentile
                ?? fieldExperience.FIRST_INPUT_DELAY_MS?.percentile
                ?? null;
  const fieldCLS = fieldExperience.CUMULATIVE_LAYOUT_SHIFT_SCORE?.percentile != null
    ? fieldExperience.CUMULATIVE_LAYOUT_SHIFT_SCORE.percentile / 100
    : null;

  // Top opportunities sorted by savings ; these are the actionable fixes
  const opportunities = Object.entries(audits)
    .filter(([, a]) => a?.details?.type === 'opportunity' && (a.numericValue || 0) > 0)
    .map(([id, a]) => ({
      id,
      title: a.title,
      savingsMs: Math.round(a.numericValue || 0),
      description: (a.description || '').replace(/\[.*?\]\(.*?\)/g, '').trim().slice(0, 200),
    }))
    .sort((a, b) => b.savingsMs - a.savingsMs)
    .slice(0, 5);

  // Top diagnostics (non-opportunity issues worth showing)
  const diagnostics = Object.entries(audits)
    .filter(([, a]) => a?.score !== null && a?.score !== undefined && a.score < 0.9 && a.details?.type === 'diagnostic')
    .map(([id, a]) => ({ id, title: a.title, score: a.score }))
    .sort((a, b) => a.score - b.score)
    .slice(0, 5);

  return {
    strategy,
    score,
    lab: {
      lcp: { value: lcp, status: classify('LCP', lcp) },
      inp: { value: inp, status: classify('INP', inp) },
      cls: { value: cls, status: classify('CLS', cls) },
    },
    field: fieldLCP || fieldINP || fieldCLS ? {
      lcp: { value: fieldLCP, status: classify('LCP', fieldLCP) },
      inp: { value: fieldINP, status: classify('INP', fieldINP) },
      cls: { value: fieldCLS, status: classify('CLS', fieldCLS) },
    } : null,
    opportunities,
    diagnostics,
  };
}

/**
 * Run PSI for an array of URLs across desktop + mobile.
 * Errors on individual URLs are captured but don't abort the whole run.
 */
export async function auditPageSpeed(urls) {
  const results = [];
  for (const url of urls.slice(0, MAX_URLS_PER_CLIENT)) {
    try {
      const [mobile, desktop] = await Promise.all([
        runPSI(url, 'mobile'),
        runPSI(url, 'desktop'),
      ]);
      results.push({ url, mobile, desktop });
    } catch (err) {
      results.push({ url, error: err.message });
    }
  }

  // Roll-up statistics ; what fraction of URLs have failing CWVs?
  const withData = results.filter((r) => r.mobile);
  const failingMobile = withData.filter((r) =>
    r.mobile.lab.lcp.status === 'poor' ||
    r.mobile.lab.inp.status === 'poor' ||
    r.mobile.lab.cls.status === 'poor'
  ).length;

  const avgMobileScore = withData.length
    ? Math.round(withData.reduce((s, r) => s + (r.mobile?.score || 0), 0) / withData.length)
    : null;

  return {
    generatedAt: new Date().toISOString(),
    urlsAudited: withData.length,
    avgMobileScore,
    urlsFailingMobileCWV: failingMobile,
    results,
  };
}

/**
 * Format for the Claude analysis prompt.
 */
export function formatPageSpeedForPrompt(psiData) {
  if (!psiData || !psiData.urlsAudited) return '\nCore Web Vitals: no data (PSI call failed or PSI not yet wired).\n';
  const lines = [
    '',
    'Core Web Vitals (PageSpeed Insights):',
    `  URLs audited: ${psiData.urlsAudited}`,
    `  Avg mobile performance score: ${psiData.avgMobileScore}/100`,
    `  URLs with any poor mobile CWV: ${psiData.urlsFailingMobileCWV}`,
    '  Per-URL mobile metrics:',
  ];
  for (const r of psiData.results.slice(0, 10)) {
    if (r.error) {
      lines.push(`    - ${r.url}: ERROR ${r.error.slice(0, 80)}`);
      continue;
    }
    const m = r.mobile;
    const fmt = (metric, unit = 'ms') => {
      const v = m.lab[metric].value;
      const vDisplay = metric === 'cls' ? (v?.toFixed(3) ?? ';') : (v != null ? Math.round(v) + unit : ';');
      return `${metric.toUpperCase()} ${vDisplay} [${m.lab[metric].status}]`;
    };
    lines.push(`    - ${r.url} score:${m.score}/100 | ${fmt('lcp')} | ${fmt('inp')} | ${fmt('cls', '')}`);
    if (m.opportunities.length > 0) {
      const topOps = m.opportunities.slice(0, 2).map((o) => `${o.title} (save ~${o.savingsMs}ms)`).join('; ');
      lines.push(`      opportunities: ${topOps}`);
    }
  }
  return lines.join('\n');
}
