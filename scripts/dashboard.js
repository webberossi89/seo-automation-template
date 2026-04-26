/**
 * scripts/dashboard.js
 * Local client management dashboard.
 * Lets you edit businessDescription, targetKeywords, competitors, branding, and more.
 *
 * Usage: node scripts/dashboard.js
 * Opens: http://localhost:3001
 */

import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENTS_PATH = path.join(__dirname, '../config/clients.js');
const PORT = process.env.PORT || 3001;

const app = express();
app.use(express.json());

// ─── Basic auth (only enforced when DASHBOARD_PASSWORD is set) ───────────────
if (process.env.DASHBOARD_PASSWORD) {
  app.use((req, res, next) => {
    const auth = req.headers['authorization'];
    if (auth) {
      const [scheme, encoded] = auth.split(' ');
      if (scheme === 'Basic' && encoded) {
        const decoded = Buffer.from(encoded, 'base64').toString('utf8');
        const [, password] = decoded.split(':');
        if (password === process.env.DASHBOARD_PASSWORD) return next();
      }
    }
    res.setHeader('WWW-Authenticate', 'Basic realm="SEO Dashboard"');
    res.status(401).send('Unauthorized');
  });
}

// ─── Read clients from file (dynamic import, cache-busted) ───────────────────
async function readClients() {
  const mod = await import(`${CLIENTS_PATH}?t=${Date.now()}`);
  return mod.clients;
}

// ─── Write clients back to clients.js ────────────────────────────────────────
//
// Field-preserving serializer. The previous template-based writer maintained
// a hardcoded whitelist of fields to emit; anything outside that list (e.g.
// mode, tags, gbpBusinessId before it was added, branding.ogImage, contentVerticals)
// got silently stripped on every dashboard save. This walks the object and
// emits every present field, with special handling for multi-line strings
// (template literals) and small heuristics for nice formatting.

const VALID_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function renderKey(k) {
  return VALID_IDENT.test(k) ? k : JSON.stringify(k);
}

function renderTemplateString(s) {
  // Template-literal-safe escaping: backslash, backtick, and ${ all escape.
  return '`' + String(s).replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${') + '`';
}

function renderSingleLineString(s) {
  // Match the existing single-quoted style. Escape backslash and single
  // quote; everything else passes through. Newlines force a template
  // literal one branch up so we don't need to handle them here.
  return "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
}

function renderValue(v, indent) {
  const pad = '  '.repeat(indent);
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  if (typeof v === 'string') {
    if (v.includes('\n')) return renderTemplateString(v);
    return renderSingleLineString(v);
  }
  if (Array.isArray(v)) {
    if (v.length === 0) return '[]';
    const items = v.map((x) => '  '.repeat(indent + 1) + renderValue(x, indent + 1));
    return '[\n' + items.join(',\n') + ',\n' + pad + ']';
  }
  if (typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length === 0) return '{}';
    const items = keys.map((k) => `${pad}  ${renderKey(k)}: ${renderValue(v[k], indent + 1)}`);
    return '{\n' + items.join(',\n') + ',\n' + pad + '}';
  }
  return JSON.stringify(v);
}

function writeClients(clients) {
  // Apply default branding values without overwriting user-set fields, so
  // newly-added clients get sensible defaults but existing entries stay
  // exactly as they were.
  const normalized = clients.map((c) => {
    const out = { ...c };
    out.branding = {
      logo: c.branding?.logo || `./assets/${c.id}/logo.png`,
      primaryColor: c.branding?.primaryColor || '#000000',
      accentColor: c.branding?.accentColor || '#FF0000',
      ...(c.branding || {}),
    };
    if (out.ahrefsTargetCountry === undefined) out.ahrefsTargetCountry = 'us';
    if (out.locationCode === undefined) out.locationCode = 2840;
    if (out.contentCalendarArticles === undefined) out.contentCalendarArticles = 8;
    if (out.active === undefined) out.active = true;
    return out;
  });

  const entries = normalized.map((c) => '  ' + renderValue(c, 1));

  const content = `/**
 * config/clients.js
 * All client definitions for the SEO reporting system.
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
 *   reportRecipients    - client email(s) ; receives final approved report
 *   reviewRecipient     - the operator's email ; receives report first for approval
 *   businessDescription - 2-3 sentences: what the business does, who they serve, core services/USP.
 *                         Referenced in every AI prompt ; the more detail, the better the analysis.
 *   targetKeywords      - keywords you want the site to rank for. Provided upfront at project start;
 *                         Claude supplements these monthly from competitor gaps and GSC data.
 *   ahrefsTargetCountry   - ISO 2-letter country code for Ahrefs (e.g. 'us', 'ca')
 *   locationCode          - DataForSEO location code (2840 = USA, 2124 = Canada)
 *   contentCalendarArticles  - total articles to plan per month, spread across 4 weeks (default: 8)
 *   active                - set false to skip in pipeline
 */

export const clients = [
${entries.join(',\n')}
];
`;

  fs.writeFileSync(CLIENTS_PATH, content, 'utf8');
}

function esc(s) {
  return String(s || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

// ─── API routes ───────────────────────────────────────────────────────────────

// Todo document for manual-mode clients. Generated by
// scripts/run-manual-client.js after a manual scan. Returns raw markdown
// so the operator can paste it into Claude Code in one copy.
app.get('/api/clients/:id/todo', async (req, res) => {
  try {
    const { getCurrentMonthLabel } = await import(`${path.join(__dirname, '../lib/utils.js')}?t=${Date.now()}`);
    const month = req.query.month || getCurrentMonthLabel();
    const todoPath = path.join(__dirname, `../data/${req.params.id}/${month}/todo.md`);
    if (!fs.existsSync(todoPath)) {
      return res.status(404).type('text/plain').send(`No todo document for ${req.params.id} ${month}. Run: node scripts/run-manual-client.js ${req.params.id} ${month}`);
    }
    res.type('text/markdown').send(fs.readFileSync(todoPath, 'utf8'));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Self-audit report ; written daily by scripts/14-audit-system.js.
// Surfaces silent drift between expected and actual system state so
// recurring errors can be caught before a human notices them.
app.get('/api/audit', (req, res) => {
  try {
    const auditPath = path.join(__dirname, '../data/_audit.json');
    if (!fs.existsSync(auditPath)) {
      return res.json({ present: false });
    }
    const report = JSON.parse(fs.readFileSync(auditPath, 'utf8'));
    res.json({ present: true, ...report });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Trigger a fresh audit on demand. Useful from the dashboard UI to
// validate state after manual fixes without waiting for the next cron.
app.post('/api/audit/run', async (req, res) => {
  try {
    const { runSystemAudit, saveAuditReport } = await import(`${path.join(__dirname, '../lib/system-audit.js')}?t=${Date.now()}`);
    const { clients: clientsList } = await import(`${path.join(__dirname, '../config/clients.js')}?t=${Date.now()}`);
    const { getCurrentMonthLabel } = await import(`${path.join(__dirname, '../lib/utils.js')}?t=${Date.now()}`);
    const report = await runSystemAudit(clientsList, getCurrentMonthLabel());
    saveAuditReport(report);
    res.json({ ok: true, summary: report.summary, failures: report.summary.totalFailures });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/clients', async (req, res) => {
  try {
    const clients = await readClients();
    res.json(clients);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/clients/:id', async (req, res) => {
  try {
    const clients = await readClients();
    const client = clients.find((c) => c.id === req.params.id);
    if (!client) return res.status(404).json({ error: 'Client not found' });
    res.json(client);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/clients/:id', async (req, res) => {
  try {
    const clients = await readClients();
    const idx = clients.findIndex((c) => c.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'Client not found' });
    clients[idx] = { ...clients[idx], ...req.body };
    writeClients(clients);

    // Auto-commit to GitHub if credentials are configured
    if (process.env.GITHUB_TOKEN && process.env.GITHUB_REPO) {
      try {
        const content = fs.readFileSync(CLIENTS_PATH, 'utf8');
        const encoded = Buffer.from(content).toString('base64');
        const [owner, repo] = process.env.GITHUB_REPO.split('/');
        const filePath = 'config/clients.js';
        const apiBase = `https://api.github.com/repos/${owner}/${repo}/contents/${filePath}`;

        // Get current SHA
        const getRes = await fetch(apiBase, {
          headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, 'User-Agent': 'seo-dashboard' },
        });
        const { sha } = await getRes.json();

        // Commit updated file
        await fetch(apiBase, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
            'Content-Type': 'application/json',
            'User-Agent': 'seo-dashboard',
          },
          body: JSON.stringify({
            message: `dashboard: update ${req.params.id}`,
            content: encoded,
            sha,
          }),
        });
      } catch (ghErr) {
        console.warn('GitHub auto-commit failed:', ghErr.message);
      }
    }

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Serve latest report PDF ─────────────────────────────────────────────────
app.get('/api/clients/:id/report', async (req, res) => {
  try {
    const dataRoot = path.join(__dirname, '../data', req.params.id);
    if (!fs.existsSync(dataRoot)) return res.status(404).json({ error: 'No data folder found' });

    // Find the most recent month folder with a report.pdf
    const months = fs.readdirSync(dataRoot)
      .filter((d) => /^\d{4}-\d{2}$/.test(d))
      .sort()
      .reverse();

    for (const month of months) {
      const pdfPath = path.join(dataRoot, month, 'report.pdf');
      if (fs.existsSync(pdfPath)) {
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="report-${month}.pdf"`);
        return fs.createReadStream(pdfPath).pipe(res);
      }
    }
    res.status(404).json({ error: 'No report found ; run the pipeline first' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Regenerate report (re-run analysis + PDF, keeps existing data) ──────────
app.post('/api/clients/:id/regenerate', async (req, res) => {
  const { id } = req.params;
  try {
    const clients = await readClients();
    const client = clients.find((c) => c.id === id);
    if (!client) return res.status(404).json({ error: 'Client not found' });

    // Stream logs back via SSE so the UI can show progress
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.flushHeaders();

    const send = (msg) => res.write(`data: ${JSON.stringify({ msg })}\n\n`);

    const ROOT = path.join(__dirname, '..');
    const { spawn } = await import('child_process');

    // Determine current month
    const { getCurrentMonthLabel } = await import(`${ROOT}/lib/utils.js?t=${Date.now()}`);
    const month = getCurrentMonthLabel();

    const dataDir = path.join(ROOT, 'data', id, month);
    if (!fs.existsSync(path.join(dataDir, 'gsc.json'))) {
      send(`⚠ No data found for ${month} ; run the full pipeline first (scripts 01–03)`);
      res.write('data: {"done":true,"error":true}\n\n');
      return res.end();
    }

    send(`Running analysis for ${client.name} (${month})...`);

    const runScript = (script) =>
      new Promise((resolve, reject) => {
        const proc = spawn('node', [path.join(ROOT, 'scripts', script), month], {
          cwd: ROOT,
          env: { ...process.env },
        });
        proc.stdout.on('data', (d) => d.toString().trim().split('\n').forEach((l) => l && send(l)));
        proc.stderr.on('data', (d) => d.toString().trim().split('\n').forEach((l) => l && send(`⚠ ${l}`)));
        proc.on('close', (code) => code === 0 ? resolve() : reject(new Error(`${script} exited ${code}`)));
      });

    await runScript('04-analyze.js');
    send('✓ Analysis complete ; saving tasks...');
    await runScript('05-build-tasks.js');
    send('✓ Tasks saved ; generating PDF...');
    await runScript('07-generate-report.js');
    send('✓ Report ready!');

    res.write(`data: ${JSON.stringify({ done: true, month })}\n\n`);
    res.end();
  } catch (err) {
    res.write(`data: ${JSON.stringify({ msg: `✗ ${err.message}`, done: true, error: true })}\n\n`);
    res.end();
  }
});

// ─── Run full pipeline for a single client ───────────────────────────────────
app.post('/api/clients/:id/run', async (req, res) => {
  const { id } = req.params;
  try {
    const clients = await readClients();
    const client = clients.find((c) => c.id === id);
    if (!client) return res.status(404).json({ error: 'Client not found' });

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.flushHeaders();

    const send = (msg) => res.write(`data: ${JSON.stringify({ msg })}\n\n`);

    const ROOT = path.join(__dirname, '..');
    const { spawn } = await import('child_process');

    send(`Starting full pipeline for ${client.name}...`);

    const proc = spawn('node', [path.join(ROOT, 'scripts', 'orchestrator.js')], {
      cwd: ROOT,
      env: { ...process.env, CLIENT_ID: id },
    });
    proc.stdout.on('data', (d) => d.toString().trim().split('\n').forEach((l) => l && send(l)));
    proc.stderr.on('data', (d) => d.toString().trim().split('\n').forEach((l) => l && send(`⚠ ${l}`)));
    proc.on('close', (code) => {
      if (code === 0) {
        send('✓ Pipeline complete!');
        res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ msg: `✗ Pipeline exited with code ${code}`, done: true, error: true })}\n\n`);
      }
      res.end();
    });
  } catch (err) {
    res.write(`data: ${JSON.stringify({ msg: `✗ ${err.message}`, done: true, error: true })}\n\n`);
    res.end();
  }
});

// ─── Implement SEO recommendations on WordPress site ─────────────────────────
app.post('/api/clients/:id/implement', async (req, res) => {
  const { id } = req.params;
  const force = req.query.force === '1';
  try {
    const clients = await readClients();
    const client = clients.find((c) => c.id === id);
    if (!client) return res.status(404).json({ error: 'Client not found' });

    if (!client.wordpress?.url && !client.nextjs?.repoPath) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.flushHeaders();
      res.write(`data: ${JSON.stringify({ msg: '✗ No WordPress or Next.js config on this client', done: true, error: true })}\n\n`);
      return res.end();
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.flushHeaders();

    const send = (msg) => res.write(`data: ${JSON.stringify({ msg })}\n\n`);

    const ROOT = path.join(__dirname, '..');
    const { spawn } = await import('child_process');
    const { getCurrentMonthLabel } = await import(`${ROOT}/lib/utils.js?t=${Date.now()}`);
    const month = getCurrentMonthLabel();

    const dataDir = path.join(ROOT, 'data', id, month);
    if (!fs.existsSync(path.join(dataDir, 'analysis.json'))) {
      send(`✗ No analysis.json for ${month} ; run the full pipeline first (scripts 01–04)`);
      res.write('data: {"done":true,"error":true}\n\n');
      return res.end();
    }

    send(`Starting implementation for ${client.name} (${month})...`);
    send(`Phases: content drafts → meta updates → schema injection`);

    const args = [path.join(ROOT, 'scripts', '10-implement.js'), id, month];
    if (force) args.push('--force');
    const proc = spawn('node', args, {
      cwd: ROOT,
      env: { ...process.env },
    });
    proc.stdout.on('data', (d) => d.toString().trim().split('\n').forEach((l) => l && send(l)));
    proc.stderr.on('data', (d) => d.toString().trim().split('\n').forEach((l) => l && send(`⚠ ${l}`)));
    proc.on('close', (code) => {
      if (code === 0) {
        send('✓ Implementation complete ; posts committed to GitHub, Vercel deploying');
        res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ msg: `✗ Process exited with code ${code}`, done: true, error: true })}\n\n`);
      }
      res.end();
    });
  } catch (err) {
    res.write(`data: ${JSON.stringify({ msg: `✗ ${err.message}`, done: true, error: true })}\n\n`);
    res.end();
  }
});

// ─── Task tracking ────────────────────────────────────────────────────────────
app.get('/api/content-schedule/:clientId', async (req, res) => {
  try {
    const { getCurrentMonthLabel } = await import(`${path.join(__dirname, '../lib/utils.js')}?t=${Date.now()}`);
    const month = req.query.month || getCurrentMonthLabel();
    // Posts can live in two places: committed schedules/<id>-<month>.json
    // (in git, available on every container) or data/<id>/<month>/content-schedule.json
    // (the implement step writes here on the volume). Merge both, dedupe by
    // slug, and pick whichever entry has the more advanced status. The publish
    // script writes status updates to whichever file it read from, so either
    // source can hold the freshest state; ranking avoids a stale "pending_review"
    // in one file masking a "published" entry in the other.
    const committedPath = path.join(__dirname, `../schedules/${req.params.clientId}-${month}.json`);
    const dataPath = path.join(__dirname, `../data/${req.params.clientId}/${month}/content-schedule.json`);

    let committed = null;
    let dataFile = null;
    try { if (fs.existsSync(committedPath)) committed = JSON.parse(fs.readFileSync(committedPath, 'utf8')); } catch {}
    try { if (fs.existsSync(dataPath))      dataFile  = JSON.parse(fs.readFileSync(dataPath, 'utf8')); } catch {}

    if (!committed && !dataFile) return res.json({ posts: [] });

    const STATUS_RANK = { published: 5, publishing: 4, pending: 3, error: 2, pending_review: 1 };
    const rankOf = (p) => STATUS_RANK[p?.status] ?? 0;
    const bySlug = new Map();
    for (const p of committed?.posts || []) bySlug.set(p.slug, p);
    for (const p of dataFile?.posts || []) {
      const existing = bySlug.get(p.slug);
      if (!existing || rankOf(p) >= rankOf(existing)) bySlug.set(p.slug, p);
    }

    res.json({
      posts: [...bySlug.values()].sort((a, b) => (a.publishDate || '').localeCompare(b.publishDate || '')),
      githubRepo: dataFile?.githubRepo || committed?.githubRepo,
      clientId: req.params.clientId,
      monthLabel: month,
      updatedAt: dataFile?.updatedAt || committed?.updatedAt,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// One-shot cleanup: remove the volume-side content-schedule.json for a client/month.
// Used when implement.js wrote phantom or duplicate posts and we want to reset
// back to whatever's in the committed schedules/ file.
app.delete('/api/content-schedule/:clientId/data', async (req, res) => {
  try {
    const { getCurrentMonthLabel } = await import(`${path.join(__dirname, '../lib/utils.js')}?t=${Date.now()}`);
    const month = req.query.month || getCurrentMonthLabel();
    const dataPath = path.join(__dirname, `../data/${req.params.clientId}/${month}/content-schedule.json`);
    if (!fs.existsSync(dataPath)) return res.json({ deleted: false, reason: 'file did not exist' });
    fs.unlinkSync(dataPath);
    res.json({ deleted: true, path: dataPath });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/tasks/:clientId', async (req, res) => {
  try {
    const { loadTasks } = await import(`${path.join(__dirname, '../lib/tasks.js')}?t=${Date.now()}`);
    const data = loadTasks(req.params.clientId);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/tasks/:clientId/:monthLabel/:taskId', async (req, res) => {
  try {
    const { loadTasks, saveTasks } = await import(`${path.join(__dirname, '../lib/tasks.js')}?t=${Date.now()}`);
    const { clientId, monthLabel, taskId } = req.params;
    const { status, method } = req.body;
    const validStatuses = ['not-started', 'in-progress', 'completed'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    const data = loadTasks(clientId);
    const tasks = data.months?.[monthLabel]?.tasks;
    if (!tasks) return res.status(404).json({ error: 'No tasks for that month' });
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    task.status = status;
    if (status === 'completed') {
      task.completedAt = new Date().toISOString().slice(0, 10);
      task.completedBy = method || 'manual';
    }
    if (status === 'in-progress' && !task.startedAt) {
      task.startedAt = new Date().toISOString().slice(0, 10);
    }
    saveTasks(clientId, data);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Client status (has analysis ready to implement? when did pipeline last run?) ──
app.get('/api/clients/:id/status', async (req, res) => {
  try {
    const ROOT = path.join(__dirname, '..');
    const { getCurrentMonthLabel } = await import(`${ROOT}/lib/utils.js?t=${Date.now()}`);
    const month = getCurrentMonthLabel();
    const dataDir = path.join(ROOT, 'data', req.params.id, month);
    const hasAnalysis = fs.existsSync(path.join(dataDir, 'analysis.json'));
    const hasReport = fs.existsSync(path.join(dataDir, 'report.pdf'));

    // Find the most recent month folder that contains gsc.json (pipeline ran)
    const clientDataRoot = path.join(ROOT, 'data', req.params.id);
    let lastRun = null;
    if (fs.existsSync(clientDataRoot)) {
      const months = fs.readdirSync(clientDataRoot)
        .filter((d) => /^\d{4}-\d{2}$/.test(d) && fs.existsSync(path.join(clientDataRoot, d, 'gsc.json')))
        .sort()
        .reverse();
      if (months.length) {
        const gscPath = path.join(clientDataRoot, months[0], 'gsc.json');
        const mtime = fs.statSync(gscPath).mtime;
        const m = mtime.getMonth() + 1;
        const d = mtime.getDate();
        const y = String(mtime.getFullYear()).slice(-2);
        lastRun = `${m}.${d}.${y}`;
      }
    }

    // Check for pending implementable tasks (implementable=true AND status != completed)
    const tasksFile = path.join(clientDataRoot, 'tasks.json');
    let hasPendingImplementable = false;
    if (fs.existsSync(tasksFile)) {
      try {
        const tasksData = JSON.parse(fs.readFileSync(tasksFile, 'utf8'));
        const allTasks = Object.values(tasksData.months || {}).flatMap((m) => m.tasks || []);
        hasPendingImplementable = allTasks.some(
          (t) => t.implementable === true && t.status !== 'completed'
        );
      } catch {}
    }

    res.json({ month, hasAnalysis, hasReport, lastRun, hasPendingImplementable });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Client readiness check ────────────────────────────────────────────────
app.get('/api/clients/:id/readiness', async (req, res) => {
  try {
    const clients = await readClients();
    const client = clients.find((c) => c.id === req.params.id);
    if (!client) return res.status(404).json({ error: 'Client not found' });

    const ROOT = path.join(__dirname, '..');
    const keyPath = client.serviceAccountKey?.replace(/^\.\//, '');

    const checks = {
      gscKey:              !!keyPath && fs.existsSync(path.join(ROOT, keyPath)),
      githubRepo:          !!(client.nextjs?.githubRepo),
      businessDescription: !!(client.businessDescription?.trim()),
      keywords:            (client.targetKeywords?.length || 0) > 0,
      recipients:          (client.reportRecipients?.length || 0) > 0,
    };
    const passed = Object.values(checks).filter(Boolean).length;
    const total  = Object.keys(checks).length;

    res.json({ checks, passed, total, ready: passed === total });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/clients', async (req, res) => {
  try {
    const clients = await readClients();
    const body = req.body;

    if (!body.id || !body.name || !body.domain) {
      return res.status(400).json({ error: 'id, name, and domain are required' });
    }
    if (clients.find((c) => c.id === body.id)) {
      return res.status(400).json({ error: `Client ID '${body.id}' already exists` });
    }

    // Create folder structure
    const ROOT = path.join(__dirname, '..');
    const dataDir = path.join(ROOT, 'data', body.id);
    const assetsDir = path.join(ROOT, 'assets', body.id);
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    if (!fs.existsSync(assetsDir)) fs.mkdirSync(assetsDir, { recursive: true });

    const newClient = {
      id: body.id,
      name: body.name,
      domain: body.domain,
      gscProperty: body.gscProperty || `https://${body.domain}/`,
      serviceAccountKey: body.serviceAccountKey || `./keys/${body.id}-key.json`,
      competitors: body.competitors || [],
      branding: {
        logo: `./assets/${body.id}/logo.png`,
        primaryColor: body.branding?.primaryColor || '#000000',
        accentColor: body.branding?.accentColor || '#ffffff',
      },
      reportRecipients: body.reportRecipients || [],
      reviewRecipient: body.reviewRecipient || '',
      businessDescription: body.businessDescription || '',
      targetKeywords: body.targetKeywords || [],
      ahrefsTargetCountry: body.ahrefsTargetCountry || 'us',
      locationCode: body.locationCode || 2840,
      contentCalendarArticles: body.contentCalendarArticles || 8,
      ...(body.wordpress ? { wordpress: body.wordpress } : {}),
      active: false, // default inactive until fully configured
    };

    clients.push(newClient);
    writeClients(clients);

    // Auto-commit to GitHub if credentials are configured
    if (process.env.GITHUB_TOKEN && process.env.GITHUB_REPO) {
      try {
        const content = fs.readFileSync(CLIENTS_PATH, 'utf8');
        const encoded = Buffer.from(content).toString('base64');
        const [owner, repo] = process.env.GITHUB_REPO.split('/');
        const filePath = 'config/clients.js';
        const apiBase = `https://api.github.com/repos/${owner}/${repo}/contents/${filePath}`;
        const getRes = await fetch(apiBase, {
          headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, 'User-Agent': 'seo-dashboard' },
        });
        const { sha } = await getRes.json();
        await fetch(apiBase, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
            'Content-Type': 'application/json',
            'User-Agent': 'seo-dashboard',
          },
          body: JSON.stringify({
            message: `dashboard: add client ${body.id}`,
            content: encoded,
            sha,
          }),
        });
      } catch (ghErr) {
        console.warn('GitHub auto-commit failed:', ghErr.message);
      }
    }

    res.json({ ok: true, client: newClient });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Implementation log (all implement.json files aggregated) ─────────────────
app.get('/api/clients/:id/implement-log', async (req, res) => {
  try {
    const dataRoot = path.join(__dirname, '../data', req.params.id);

    // Aggregate content/meta/schema actions from per-month implement.json logs
    const posts = [], metaUpdates = [], schemaInjections = [], refreshes = [];
    if (fs.existsSync(dataRoot)) {
      const months = fs.readdirSync(dataRoot)
        .filter((d) => /^\d{4}-\d{2}$/.test(d))
        .sort()
        .reverse();

      for (const month of months) {
        const implPath = path.join(dataRoot, month, 'implement.json');
        if (!fs.existsSync(implPath)) continue;
        const record = JSON.parse(fs.readFileSync(implPath, 'utf8'));

        for (const c of record.content || []) {
          // 'created' = WordPress drafts, 'draft' = ditto, 'scheduled' = Next.js
          // posts pushed to a branch awaiting publish via 10b-publish-scheduled.js
          if (['created', 'draft', 'scheduled'].includes(c.status)) posts.push({ ...c, month });
        }
        for (const m of record.metaUpdates || []) {
          if (m.status === 'updated') metaUpdates.push({ ...m, month });
        }
        for (const s of record.schemaInjections || []) {
          if (s.status === 'injected' || s.status === 'snippet_provided') schemaInjections.push({ ...s, month });
        }
        for (const r of record.refreshes || []) {
          if (r.status === 'refreshed') refreshes.push({ ...r, month });
        }
      }
    }

    // Pull completed tasks from tasks.json for the current month ; these
    // surface auto-implemented tasks (completedBy='auto') and manually
    // ticked-off tasks (completedBy='manual') in the same panel.
    let completedTasks = [];
    let completedTasksMonth = null;
    try {
      const { loadTasks } = await import(`${path.join(__dirname, '../lib/tasks.js')}?t=${Date.now()}`);
      const { getCurrentMonthLabel } = await import(`${path.join(__dirname, '../lib/utils.js')}?t=${Date.now()}`);
      const tasksData = loadTasks(req.params.id);
      const months = Object.keys(tasksData.months || {}).sort().reverse();
      if (months.length) {
        completedTasksMonth = months[0];
        completedTasks = (tasksData.months[completedTasksMonth].tasks || [])
          .filter((t) => t.status === 'completed');
      }
    } catch {
      // If tasks.json doesn't exist or fails to load, just return empty.
    }

    res.json({ posts, metaUpdates, schemaInjections, refreshes, completedTasks, completedTasksMonth });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Generate Claude Code prompt for a manual task ───────────────────────────
app.post('/api/clients/:id/task-prompt', async (req, res) => {
  const { task, rationale, clientName, domain, businessDescription, repoPath, githubRepo } = req.body;

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'ANTHROPIC_API_KEY not set' });

  // Gather existing pages for context
  const ROOT = path.join(__dirname, '..');
  let existingPages = [];
  try {
    const clients = await readClients();
    const client = clients.find((c) => c.id === req.params.id);
    const localRepo = client?.nextjs?.repoPath;
    if (localRepo && fs.existsSync(path.join(localRepo, 'app'))) {
      const findPages = (dir, base = '') => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory()) findPages(path.join(dir, entry.name), `${base}/${entry.name}`);
          else if (entry.name === 'page.tsx') existingPages.push(base || '/');
        }
      };
      findPages(path.join(localRepo, 'app'));
    }
  } catch {}

  const systemPrompt = `You write precise implementation prompts for Claude Code ; an AI coding agent that works directly in a terminal on a Next.js codebase.

The prompt you produce will be pasted verbatim into a Claude Code session. Claude Code will read it and implement the task autonomously. It must contain everything Claude Code needs ; no follow-up questions should be required.

SITE CONTEXT:
- Framework: Next.js 14 App Router, TypeScript
- Styling: inline styles only ; no Tailwind, no CSS modules, no external UI libraries
- Components available: Link (next/link), Metadata (next/dist/lib/metadata/types/metadata-interfaces), Script (next/script)
- Global CSS classes: .container, .btn-yellow, .btn-outline, .section-label, .results-bar, .pain-grid, .services-grid
- Design: dark hero (#0a0a0a), green accent (#2D8A45), Barlow font (900 weight headings), white/grey alternating sections
- Pattern to follow: app/roofing/page.tsx is the canonical reference for service pages
- Server components only ; never add "use client" unless strictly required
- Existing pages: ${existingPages.join(', ') || 'unknown'}

BUSINESS:
- Name: ${clientName}
- Domain: ${domain}
- Description: ${businessDescription}

OUTPUT FORMAT:
- Start with the exact file path to create or modify (e.g. "Create app/my-page/page.tsx")
- Include all data arrays with real copy (no placeholders like "[insert text here]")
- Specify every section's structure, styles, and content in full
- End with: commit all changes and push to git
- Keep it tight ; no preamble, no explanation, just the instruction`;

  const userMessage = `Generate a Claude Code implementation prompt for this SEO task:

TASK: ${task}
RATIONALE: ${rationale}

The prompt must:
1. Specify the exact file path(s) to create or modify
2. Include all data (copy, styles, structure) ; no placeholders
3. Follow the existing site's design system exactly
4. Target the right SEO keywords implied by the task
5. End with an instruction to commit and push to git`;

  try {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.flushHeaders();

    const send = (chunk) => res.write(`data: ${JSON.stringify({ chunk })}\n\n`);

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-opus-4-5',
        max_tokens: 4096,
        stream: true,
        system: systemPrompt,
        messages: [{ role: 'user', content: userMessage }],
      }),
    });

    if (!response.ok) {
      const err = await response.text();
      res.write(`data: ${JSON.stringify({ error: err })}\n\n`);
      return res.end();
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        try {
          const ev = JSON.parse(line.slice(5).trim());
          if (ev.type === 'content_block_delta' && ev.delta?.text) send(ev.delta.text);
        } catch {}
      }
    }

    res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
    res.end();
  } catch (err) {
    res.write(`data: ${JSON.stringify({ error: err.message, done: true })}\n\n`);
    res.end();
  }
});

// ─── Dashboard HTML ───────────────────────────────────────────────────────────
const HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="light" />
  <title>SEO System ; Client Dashboard</title>
  <style>
    :root { color-scheme: light; }
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      background: #f2f2f2;
      color: #111;
      min-height: 100vh;
    }

    header {
      background: #fff;
      border-bottom: 2px solid #000;
      padding: 0 32px;
      height: 56px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .logo {
      font-size: 13px;
      font-weight: 700;
      letter-spacing: 0.12em;
      text-transform: uppercase;
      color: #000;
    }

    .logo span { color: #000; }

    .header-tag {
      font-size: 11px;
      color: #999;
      letter-spacing: 0.06em;
      text-transform: uppercase;
    }

    main { max-width: 960px; margin: 0 auto; padding: 40px 24px; }

    /* ── Client list ── */
    #list-view h1 {
      font-size: 22px;
      font-weight: 700;
      color: #000;
      margin-bottom: 6px;
    }

    #list-view .subtitle {
      font-size: 13px;
      color: #888;
      margin-bottom: 32px;
    }

    .client-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
      gap: 14px;
    }

    .client-card {
      background: #fff;
      border: 1.5px solid #e0e0e0;
      border-radius: 10px;
      padding: 22px 24px;
      cursor: pointer;
      transition: border-color 0.15s, transform 0.1s;
    }

    .client-card:hover {
      border-color: #000;
      transform: translateY(-1px);
    }

    .client-card-name {
      font-size: 15px;
      font-weight: 700;
      color: #000;
      margin-bottom: 4px;
    }

    .client-card-domain {
      font-size: 12px;
      color: #999;
      margin-bottom: 14px;
    }

    .client-card-meta {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
    }

    .pill {
      font-size: 10px;
      font-weight: 600;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      padding: 3px 8px;
      border-radius: 4px;
      background: #f0f0f0;
      color: #666;
    }

    .pill.active { background: #000; color: #fff; }
    .pill.inactive { background: #f0f0f0; color: #999; }
    .pill.has-kw { background: #111; color: #fff; }
    .pill.tag-pill { background: #1f6fb2; color: #fff; }
    .pill.tag-pill[data-tag="GBP only"] { background: #2255bb; }
    .pill.tag-pill[data-tag="manual"] { background: #6b21a8; }

    /* ── Edit view ── */
    #edit-view { display: none; }

    .back-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      color: #999;
      cursor: pointer;
      margin-bottom: 28px;
      background: none;
      border: none;
      padding: 0;
    }

    .back-btn:hover { color: #000; }

    #actions-menu button:hover { background: #f5f5f5 !important; }

    .edit-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      margin-bottom: 36px;
    }

    .edit-title { font-size: 22px; font-weight: 700; color: #000; }
    .edit-domain { font-size: 13px; color: #999; margin-top: 3px; }

    .status-toggle {
      display: flex;
      align-items: center;
      gap: 10px;
      font-size: 12px;
      color: #555;
      cursor: pointer;
      background: #fff;
      border: 1.5px solid #e0e0e0;
      border-radius: 6px;
      padding: 8px 14px;
      user-select: none;
      transition: border-color 0.15s;
    }

    .status-toggle:hover { border-color: #000; }

    .toggle-dot {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      background: #ddd;
      transition: background 0.15s;
    }

    .toggle-dot.on { background: #22c55e; }

    .section {
      background: #fff;
      border: 1.5px solid #e0e0e0;
      border-radius: 10px;
      padding: 24px;
      margin-bottom: 16px;
    }

    .section-title {
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.14em;
      text-transform: uppercase;
      color: #bbb;
      margin-bottom: 16px;
    }

    label {
      display: block;
      font-size: 12px;
      font-weight: 600;
      color: #666;
      margin-bottom: 6px;
      margin-top: 16px;
    }

    label:first-of-type { margin-top: 0; }

    input[type="text"], textarea, select {
      width: 100%;
      background: #fafafa;
      border: 1.5px solid #e0e0e0;
      border-radius: 6px;
      color: #111;
      font-size: 13px;
      font-family: inherit;
      padding: 9px 12px;
      outline: none;
      transition: border-color 0.15s;
    }

    input[type="text"]:focus, textarea:focus {
      border-color: #000;
      background: #fff;
    }

    textarea { resize: vertical; min-height: 80px; line-height: 1.6; }

    .color-row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 14px;
    }

    .color-field {
      display: flex;
      align-items: center;
      gap: 10px;
    }

    .color-field input[type="text"] { flex: 1; }

    .color-swatch {
      width: 32px;
      height: 32px;
      border-radius: 6px;
      border: 1.5px solid #e0e0e0;
      flex-shrink: 0;
      cursor: pointer;
      position: relative;
      overflow: hidden;
    }

    .color-swatch input[type="color"] {
      opacity: 0;
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      cursor: pointer;
      border: none;
      padding: 0;
    }

    /* ── Tag inputs ── */
    .tag-input-wrapper {
      background: #fafafa;
      border: 1.5px solid #e0e0e0;
      border-radius: 6px;
      padding: 8px;
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      min-height: 44px;
      cursor: text;
      transition: border-color 0.15s;
    }

    .tag-input-wrapper:focus-within { border-color: #000; background: #fff; }

    .tag {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      background: #111;
      border-radius: 4px;
      padding: 3px 8px;
      font-size: 12px;
      color: #fff;
    }

    .tag-kw { background: #000; color: #fff; }
    .tag-comp { background: #333; color: #fff; }

    .tag-remove {
      cursor: pointer;
      color: #888;
      font-size: 14px;
      line-height: 1;
      padding: 0 2px;
    }

    .tag-remove:hover { color: #fff; }

    .tag-input {
      background: none;
      border: none;
      outline: none;
      color: #111;
      font-size: 12px;
      font-family: inherit;
      min-width: 160px;
      flex: 1;
      padding: 3px 4px;
    }

    .tag-hint {
      font-size: 11px;
      color: #bbb;
      margin-top: 5px;
    }

    /* ── Save bar ── */
    .save-bar {
      position: sticky;
      bottom: 0;
      background: #fff;
      border-top: 1.5px solid #e0e0e0;
      padding: 16px 24px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin: 0 -24px -40px;
      border-radius: 0 0 10px 10px;
    }

    .save-status { font-size: 12px; color: #bbb; }
    .save-status.saved { color: #000; font-weight: 600; }
    .save-status.error { color: #cc0000; }

    .save-btn {
      background: #000;
      color: #fff;
      border: none;
      border-radius: 6px;
      padding: 9px 22px;
      font-size: 13px;
      font-weight: 700;
      cursor: pointer;
      transition: background 0.15s;
    }

    .save-btn:hover { background: #333; }
    .save-btn:disabled { background: #ddd; color: #aaa; cursor: not-allowed; }

    @keyframes pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.6; transform: scale(1.3); }
    }

    .site-type-btn {
      background: #fff;
      color: #555;
      border: 1.5px solid #e0e0e0;
      border-radius: 6px;
      padding: 7px 18px;
      font-size: 12px;
      font-weight: 700;
      cursor: pointer;
      letter-spacing: 0.04em;
      transition: border-color 0.1s, color 0.1s;
    }
    .site-type-btn:hover { border-color: #999; color: #000; }
    .site-type-btn.active { background: #000; color: #fff; border-color: #000; }

    .task-row { display:flex; align-items:flex-start; gap:12px; padding:10px 0; border-bottom:1.5px solid #f0f0f0; }
    .task-row:last-child { border-bottom:none; }
    .task-status-btn { flex-shrink:0; width:110px; padding:5px 10px; border-radius:6px; border:1.5px solid #e0e0e0; font-size:10px; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; cursor:pointer; text-align:center; transition:background 0.15s; }
    .task-status-btn.not-started  { background:#fff; color:#aaa; }
    .task-status-btn.in-progress  { background:#fff3cd; color:#856404; border-color:#ffc107; }
    .task-status-btn.completed    { background:#d4edda; color:#155724; border-color:#28a745; }
    .task-impl-tag { flex-shrink:0; padding:4px 8px; border-radius:4px; font-size:10px; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; }
    .task-impl-tag.auto   { background:#e8f4fd; color:#0066cc; border:1.5px solid #b3d9f7; }
    .task-impl-tag.manual { background:#f5f5f5; color:#888; border:1.5px solid #e0e0e0; }
    .task-text { flex:1; }
    .task-text-main { font-size:12px; font-weight:600; color:#111; line-height:1.4; }
    .task-text-rationale { font-size:11px; color:#888; margin-top:3px; line-height:1.5; }
    .task-carried-tag { display:inline-block; margin-left:6px; padding:1px 6px; border-radius:3px; background:#f3e8ff; color:#7c3aed; border:1px solid #e9d5ff; font-size:9px; font-weight:700; letter-spacing:0.05em; text-transform:uppercase; vertical-align:1px; }
    .task-priority-dot { flex-shrink:0; width:8px; height:8px; border-radius:50%; margin-top:5px; }
    .task-priority-dot.high   { background:#cc0000; }
    .task-priority-dot.medium { background:#e88c00; }
    .task-priority-dot.low    { background:#aaa; }

    /* ── Implementation log ── */
    .impl-group-heading { font-size:11px; font-weight:700; letter-spacing:0.1em; text-transform:uppercase; color:#bbb; margin:16px 0 8px; }
    .impl-group-heading:first-child { margin-top:0; }
    .impl-post-row { display:flex; align-items:flex-start; justify-content:space-between; gap:12px; padding:9px 0; border-bottom:1.5px solid #f0f0f0; }
    .impl-post-row:last-child { border-bottom:none; }
    .impl-post-title { font-size:12px; font-weight:600; color:#111; line-height:1.4; flex:1; }
    .impl-post-meta { display:flex; align-items:center; gap:6px; flex-shrink:0; flex-wrap:wrap; justify-content:flex-end; }
    .impl-tag { font-size:10px; font-weight:700; letter-spacing:0.06em; text-transform:uppercase; padding:3px 7px; border-radius:4px; }
    .impl-tag.month { background:#f0f0f0; color:#888; }
    .impl-tag.kw    { background:#eef4ff; color:#2255bb; border:1.5px solid #c5d9f7; }
    .impl-tag.created { background:#d4edda; color:#155724; border:1.5px solid #a8d9b5; }
    .impl-tag.draft   { background:#fff3cd; color:#856404; border:1.5px solid #ffc107; }
    .impl-tag.updated { background:#e8f4fd; color:#0066cc; border:1.5px solid #b3d9f7; }
    .impl-tag.injected,.impl-tag.snippet_provided { background:#f0ebff; color:#5b21b6; border:1.5px solid #c4b5fd; }
    .impl-tag.refreshed { background:#fff0e0; color:#b45309; border:1.5px solid #fcd4a0; }
    .impl-link { font-size:11px; color:#0066cc; text-decoration:none; font-weight:600; }
    .impl-link:hover { text-decoration:underline; }
    .impl-log-empty { font-size:12px; color:#aaa; padding:12px 0; }

    /* ── Task prompt modal ── */
    .task-instructions-btn { flex-shrink:0; padding:5px 10px; border-radius:6px; border:1.5px solid #e0e0e0; font-size:10px; font-weight:700; letter-spacing:0.06em; text-transform:uppercase; cursor:pointer; background:#fff; color:#555; transition:border-color 0.15s,color 0.15s; }
    .task-instructions-btn:hover { border-color:#000; color:#000; }
    .task-instructions-btn:disabled { color:#aaa; cursor:default; }
    .prompt-modal-overlay { display:none; position:fixed; inset:0; background:rgba(0,0,0,0.55); z-index:1000; align-items:center; justify-content:center; padding:24px; }
    .prompt-modal-overlay.open { display:flex; }
    .prompt-modal { background:#fff; border-radius:12px; width:100%; max-width:780px; max-height:88vh; display:flex; flex-direction:column; box-shadow:0 24px 64px rgba(0,0,0,0.2); }
    .prompt-modal-header { display:flex; align-items:center; justify-content:space-between; padding:18px 24px; border-bottom:1.5px solid #f0f0f0; flex-shrink:0; }
    .prompt-modal-title { font-size:13px; font-weight:700; color:#000; letter-spacing:0.02em; }
    .prompt-modal-close { background:none; border:none; font-size:20px; color:#999; cursor:pointer; line-height:1; padding:0 4px; }
    .prompt-modal-close:hover { color:#000; }
    .prompt-modal-body { flex:1; overflow-y:auto; padding:20px 24px; }
    .prompt-output { font-family:'SF Mono',Menlo,monospace; font-size:12px; line-height:1.75; color:#111; white-space:pre-wrap; word-break:break-word; min-height:120px; }
    .prompt-generating { font-size:12px; color:#aaa; font-style:italic; }
    .prompt-modal-footer { display:flex; align-items:center; justify-content:space-between; padding:14px 24px; border-top:1.5px solid #f0f0f0; flex-shrink:0; }
    .prompt-copy-btn { background:#000; color:#fff; border:none; border-radius:6px; padding:9px 20px; font-size:12px; font-weight:700; cursor:pointer; }
    .prompt-copy-btn:hover { background:#333; }
    .prompt-copy-hint { font-size:11px; color:#aaa; }

    /* ── GBP drafts ── */
    .gbp-draft-row { display:flex; align-items:flex-start; gap:12px; padding:12px 0; border-bottom:1.5px solid #f0f0f0; }
    .gbp-draft-row:last-child { border-bottom:none; }
    .gbp-draft-type { flex-shrink:0; font-size:10px; font-weight:700; letter-spacing:0.06em; text-transform:uppercase; padding:3px 8px; border-radius:4px; background:#f0f0f0; color:#888; min-width:80px; text-align:center; }
    .gbp-draft-type.description { background:#eef4ff; color:#2255bb; }
    .gbp-draft-type.service { background:#f0ebff; color:#5b21b6; }
    .gbp-draft-type.product { background:#fff0e0; color:#b45309; }
    .gbp-draft-type.post { background:#e8f4fd; color:#0066cc; }
    .gbp-draft-type.review_reply { background:#f0fdf4; color:#16a34a; }
    .gbp-draft-body { flex:1; }
    .gbp-draft-title { font-size:12px; font-weight:600; color:#111; line-height:1.4; }
    .gbp-draft-content { font-size:11px; color:#666; margin-top:4px; line-height:1.5; max-height:60px; overflow:hidden; }
    .gbp-draft-meta { display:flex; align-items:center; gap:6px; margin-top:6px; }
    .gbp-draft-status { font-size:10px; font-weight:700; letter-spacing:0.06em; text-transform:uppercase; padding:2px 6px; border-radius:3px; }
    .gbp-draft-status.pending { background:#fff3cd; color:#856404; }
    .gbp-draft-status.approved { background:#d4edda; color:#155724; }
    .gbp-draft-status.published { background:#e8f4fd; color:#0066cc; }
    .gbp-draft-status.rejected { background:#fde8e8; color:#cc0000; }
    .gbp-draft-actions { flex-shrink:0; display:flex; gap:6px; align-items:flex-start; }
    .gbp-approve-btn { background:#16a34a; color:#fff; border:none; border-radius:4px; padding:5px 10px; font-size:10px; font-weight:700; cursor:pointer; }
    .gbp-approve-btn:hover { background:#15803d; }
    .gbp-reject-btn { background:#fff; color:#cc0000; border:1.5px solid #fca5a5; border-radius:4px; padding:5px 10px; font-size:10px; font-weight:700; cursor:pointer; }
    .gbp-reject-btn:hover { background:#fef2f2; }
  </style>
</head>
<body>

<header>
  <div class="logo">Your Agency <span>SEO System</span></div>
  <div class="header-tag">Client Dashboard</div>
</header>

<main>

  <!-- ── List view ── -->
  <div id="list-view">
    <div style="display:flex;align-items:flex-start;justify-content:space-between;margin-bottom:32px">
      <div>
        <h1>Clients</h1>
        <p class="subtitle" style="margin-bottom:0">Select a client to edit their configuration.</p>
      </div>
      <button class="save-btn" onclick="startNewClient()" style="margin-top:4px">+ New Client</button>
    </div>
    <div class="client-grid" id="client-grid"></div>
  </div>

  <!-- ── Edit view ── -->
  <div id="edit-view">
    <button class="back-btn" onclick="showList()">← Back to clients</button>

    <div class="edit-header">
      <div>
        <div class="edit-title" id="edit-name"></div>
        <div class="edit-domain" id="edit-domain"></div>
      </div>
      <div style="display:flex;gap:10px;align-items:center">
        <a id="view-report-btn" href="#" target="_blank" style="display:none;background:#fff;border:1.5px solid #000;color:#000;border-radius:6px;padding:8px 16px;font-size:12px;font-weight:700;text-decoration:none;cursor:pointer;">↗ View Report</a>
        <div style="display:flex;flex-direction:column;align-items:center;gap:3px;">
          <button id="run-btn" onclick="runPipeline()" title="Pull all data, run AI analysis, generate report, and send for review" style="background:#000;border:1.5px solid #000;color:#fff;border-radius:6px;padding:8px 16px;font-size:12px;font-weight:700;cursor:pointer;">▶ Run Pipeline</button>
          <span id="last-run-label" style="display:none;font-size:10px;color:#999;letter-spacing:0.03em;"></span>
        </div>

        <!-- Actions dropdown -->
        <div style="position:relative;" id="actions-dropdown-wrap">
          <button onclick="toggleActionsMenu()" id="actions-toggle-btn" style="background:#fff;border:1.5px solid #e0e0e0;color:#555;border-radius:6px;padding:8px 14px;font-size:12px;font-weight:700;cursor:pointer;position:relative;">Actions ▾<span id="implement-badge" style="display:none;position:absolute;top:-5px;right:-5px;width:10px;height:10px;background:#ef4444;border-radius:50%;border:2px solid #fff;animation:pulse 1.5s infinite;"></span></button>
          <div id="actions-menu" style="display:none;position:absolute;top:100%;right:0;margin-top:6px;background:#fff;border:1.5px solid #e0e0e0;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,0.12);z-index:100;min-width:240px;padding:6px 0;">
            <button id="implement-btn" onclick="implementSEO();closeActionsMenu()" title="Run content creation, meta updates, and schema injection from this month's analysis" style="display:none;width:100%;text-align:left;background:none;border:none;padding:10px 16px;font-size:12px;font-weight:600;cursor:pointer;color:#111;">
              ⚡ Implement SEO
              <div style="font-size:10px;font-weight:400;color:#888;margin-top:2px;">Create content, update meta tags, inject schema</div>
            </button>
            <button id="implement-force-btn" onclick="implementSEO(true);closeActionsMenu()" title="Bypass all history checks and re-run implementation from scratch ; use with caution" style="display:none;width:100%;text-align:left;background:none;border:none;padding:10px 16px;font-size:12px;font-weight:600;cursor:pointer;color:#c62828;">
              ↺ Force Re-implement
              <div style="font-size:10px;font-weight:400;color:#888;margin-top:2px;">Bypasses history ; recreates all content</div>
            </button>
            <div style="border-top:1px solid #eee;margin:4px 0;"></div>
            <button id="regen-btn" onclick="regenerateReport();closeActionsMenu()" style="width:100%;text-align:left;background:none;border:none;padding:10px 16px;font-size:12px;font-weight:600;cursor:pointer;color:#111;">
              ⟳ Regenerate Report
            </button>
          </div>
        </div>

        <div class="status-toggle" id="status-toggle" onclick="toggleActive()">
          <div class="toggle-dot" id="toggle-dot"></div>
          <span id="toggle-label">Active</span>
        </div>
        <div id="readiness-pill" style="display:flex;align-items:center;gap:6px;border:1.5px solid #e0e0e0;border-radius:20px;padding:6px 12px;font-size:11px;font-weight:600;color:#999;cursor:default;" title="Setup checklist ; shows which configuration steps are complete">
          <div id="readiness-dots" style="display:flex;gap:3px;align-items:center;"></div>
          <span id="readiness-score">…</span>
        </div>
      </div>
    </div>

    <!-- Run pipeline log -->
    <div id="run-log" style="display:none;background:#0a0a0a;border:1.5px solid #333;border-radius:8px;padding:16px;margin-bottom:20px;font-family:monospace;font-size:11px;color:#00d084;max-height:260px;overflow-y:auto;line-height:1.7;"></div>

    <!-- Regenerate log -->
    <div id="regen-log" style="display:none;background:#f8f8f8;border:1.5px solid #e0e0e0;border-radius:8px;padding:16px;margin-bottom:20px;font-family:monospace;font-size:11px;color:#333;max-height:160px;overflow-y:auto;line-height:1.7;"></div>

    <!-- Implement log -->
    <div id="implement-log" style="display:none;background:#0a0a0a;border:1.5px solid #333;border-radius:8px;padding:16px;margin-bottom:20px;font-family:monospace;font-size:11px;color:#00d084;max-height:220px;overflow-y:auto;line-height:1.7;"></div>

    <!-- Identity (new clients only) -->
    <div class="section" id="identity-section" style="display:none">
      <div class="section-title">Identity</div>

      <label>Client Name</label>
      <input type="text" id="f-name" placeholder="e.g. Acme Roofing" oninput="autoSlug()" />

      <label>Client ID (slug)</label>
      <input type="text" id="f-id" placeholder="e.g. acme-roofing" />
      <div class="tag-hint">Used for folder names and filenames. Lowercase letters, numbers, and hyphens only. Auto-generated from the name.</div>

      <label>Domain</label>
      <input type="text" id="f-domain" placeholder="example.com" oninput="autoDomain()" />
    </div>

    <!-- Business context -->
    <div class="section">
      <div class="section-title">Business Context</div>

      <label>Business Description</label>
      <textarea id="f-businessDescription" rows="3"
        oninput="autosizeTextarea(this)"
        placeholder="2-3 sentences: what the business does, who they serve, core services and USP. This is passed into every AI analysis prompt."></textarea>

      <label>Target Keywords</label>
      <div class="tag-input-wrapper" onclick="document.getElementById('kw-input').focus()">
        <div id="kw-tags"></div>
        <input id="kw-input" class="tag-input" placeholder="Type a keyword and press Enter…" />
      </div>
      <div class="tag-hint">These are your committed target keywords ; Claude will supplement them monthly from data.</div>
    </div>

    <!-- Competitors -->
    <div class="section">
      <div class="section-title">Competitor Domains</div>
      <label>Competitors</label>
      <div class="tag-input-wrapper" onclick="document.getElementById('comp-input').focus()">
        <div id="comp-tags"></div>
        <input id="comp-input" class="tag-input" placeholder="e.g. competitorsite.com ; press Enter to add…" />
      </div>
      <div class="tag-hint">Used for Ahrefs keyword gap analysis each month.</div>
    </div>

    <!-- Delivery -->
    <div class="section">
      <div class="section-title">Report Delivery</div>

      <label>Report Recipients (client emails)</label>
      <div class="tag-input-wrapper" onclick="document.getElementById('recip-input').focus()">
        <div id="recip-tags"></div>
        <input id="recip-input" class="tag-input" placeholder="email@example.com ; press Enter to add…" />
      </div>

      <label>Review Recipient (your email)</label>
      <input type="text" id="f-reviewRecipient" placeholder="you@your-agency.com" />

      <label>Tags <span style="font-weight:400;color:#bbb;">(comma-separated)</span></label>
      <input type="text" id="f-tags" placeholder="GBP only, manual" />
      <div class="tag-hint">Free-form labels for categorizing clients. Examples: "GBP only" for clients we're only managing through the agent (no SEO pipeline), "manual" for operator-driven workflows. Renders as colored pills on the client cards.</div>
    </div>

    <!-- Branding -->
    <div class="section">
      <div class="section-title">Branding</div>
      <div class="color-row">
        <div>
          <label>Primary Color</label>
          <div class="color-field">
            <input type="text" id="f-primaryColor" placeholder="#000000" oninput="syncSwatch('primary')" />
            <div class="color-swatch" id="swatch-primary">
              <input type="color" id="picker-primary" oninput="syncFromPicker('primary')" />
            </div>
          </div>
        </div>
        <div>
          <label>Accent Color</label>
          <div class="color-field">
            <input type="text" id="f-accentColor" placeholder="#FF0000" oninput="syncSwatch('accent')" />
            <div class="color-swatch" id="swatch-accent">
              <input type="color" id="picker-accent" oninput="syncFromPicker('accent')" />
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- GSC + Ahrefs settings -->
    <div class="section">
      <div class="section-title">Data Sources</div>

      <label>GSC Property</label>
      <input type="text" id="f-gscProperty" placeholder="https://example.com/ or sc-domain:example.com" />

      <label>Ahrefs Target Country</label>
      <input type="text" id="f-ahrefsTargetCountry" placeholder="us" style="max-width:120px" />

      <label>DataForSEO Location Code</label>
      <input type="text" id="f-locationCode" placeholder="2840" style="max-width:160px" />

      <label>Content Calendar ; Articles Per Month</label>
      <input type="number" id="f-contentCalendarArticles" placeholder="8" min="1" max="52" style="max-width:100px" />
      <div class="tag-hint">Total articles Claude plans per month, always spread evenly across 4 weeks (e.g. 8 = 2 per week, 12 = 3 per week).</div>

      <label>GBP Location Name <span style="font-weight:400;color:#bbb;">(optional)</span></label>
      <input type="text" id="f-gbpLocationName" placeholder="accounts/123456789/locations/987654321" />
      <div class="tag-hint">Google Business Profile resource name. Run <code>node scripts/00-list-gbp-locations.js</code> to find yours. Leave blank if not using GBP data.</div>
    </div>

    <!-- Site Type + Implementation -->
    <div class="section">
      <div class="section-title">Site Type</div>

      <div style="display:flex;gap:10px;margin-bottom:8px;" id="site-type-buttons">
        <button type="button" class="site-type-btn" data-type="none"    onclick="setSiteType('none')"   >None</button>
        <button type="button" class="site-type-btn" data-type="nextjs"  onclick="setSiteType('nextjs')" >Next.js</button>
        <button type="button" class="site-type-btn" data-type="wordpress" onclick="setSiteType('wordpress')">WordPress</button>
      </div>
      <div class="tag-hint" id="site-type-hint" style="margin-bottom:0;"></div>

      <!-- Next.js fields -->
      <div id="impl-nextjs" style="display:none;margin-top:20px;">
        <label>GitHub Repo</label>
        <input type="text" id="f-nextjs-githubRepo" placeholder="owner/repo-name" />
        <div class="tag-hint">GitHub repo for the Next.js site (e.g. your-org/your-site-repo). Blog posts will be committed directly via GitHub API ; no local path needed.</div>
        <label style="margin-top:12px;">Local Repo Path (optional)</label>
        <input type="text" id="f-nextjs-repoPath" placeholder="/absolute/path/to/nextjs/repo" />
        <div class="tag-hint">Only needed if running locally. Leave blank when running on Railway.</div>
      </div>

      <!-- WordPress fields -->
      <div id="impl-wordpress" style="display:none;margin-top:20px;">
        <div class="tag-hint" style="margin-bottom:16px;">Create a dedicated <strong>seo-system</strong> user (Editor role) in WP Admin, then generate an Application Password for it.</div>

        <label>WordPress Site URL</label>
        <input type="url" id="f-wp-url" placeholder="https://clientsite.com" />

        <label>WordPress Username</label>
        <input type="text" id="f-wp-username" placeholder="seo-system" style="max-width:260px" autocomplete="off" />

        <label>Application Password</label>
        <div style="display:flex;gap:8px;align-items:center;margin-bottom:4px;">
          <input type="password" id="f-wp-appPassword" placeholder="xxxx xxxx xxxx xxxx xxxx xxxx" style="flex:1;max-width:400px;" autocomplete="new-password" />
          <button type="button" onclick="toggleWpPassword()" id="wp-pw-toggle" style="background:#fff;border:1.5px solid #e0e0e0;border-radius:6px;padding:6px 12px;font-size:11px;font-weight:700;cursor:pointer;white-space:nowrap;">Show</button>
        </div>
        <div class="tag-hint">WP Admin → Users → Edit User → Application Passwords → name it "SEO System".</div>

        <label>Default Author ID</label>
        <input type="number" id="f-wp-authorId" placeholder="1" min="1" style="max-width:100px" />
        <div class="tag-hint">WP Admin → Users → hover username → check URL for user_id=X.</div>
      </div>
    </div>

    <div class="save-bar">
      <div class="save-status" id="save-status"></div>
      <button class="save-btn" id="save-btn" onclick="handleSave()">Save Changes</button>
    </div>

    <!-- Task completion section ; loaded when viewing an existing client -->
    <div class="section" id="tasks-section" style="display:none;margin-top:0;border-top:none;">
      <div class="section-title">Tasks</div>
      <div id="tasks-month-label" style="font-size:11px;color:#888;margin-bottom:14px;letter-spacing:0.05em;text-transform:uppercase;"></div>
      <div id="tasks-list"></div>
      <div id="tasks-empty" style="display:none;font-size:12px;color:#aaa;padding:12px 0;">No tasks found ; run the pipeline first to generate this month's task list.</div>
    </div>

    <!-- Content Calendar section -->
    <div class="section" id="calendar-section" style="display:none;margin-top:0;border-top:none;">
      <div class="section-title">Content Calendar</div>
      <div id="calendar-month-label" style="font-size:11px;color:#888;margin-bottom:14px;letter-spacing:0.05em;text-transform:uppercase;"></div>
      <div id="calendar-list"></div>
      <div id="calendar-empty" style="display:none;font-size:12px;color:#aaa;padding:12px 0;">No content scheduled ; run the implement step to generate the schedule.</div>
    </div>

    <!-- Claude Code prompt modal -->
    <div class="prompt-modal-overlay" id="prompt-modal-overlay" onclick="closePromptModal(event)">
      <div class="prompt-modal">
        <div class="prompt-modal-header">
          <div class="prompt-modal-title" id="prompt-modal-title">Claude Code Instructions</div>
          <button class="prompt-modal-close" onclick="closePromptModal()">×</button>
        </div>
        <div class="prompt-modal-body">
          <div class="prompt-output" id="prompt-output"></div>
        </div>
        <div class="prompt-modal-footer">
          <div class="prompt-copy-hint" id="prompt-copy-hint">Paste this directly into a Claude Code terminal session</div>
          <button class="prompt-copy-btn" id="prompt-copy-btn" onclick="copyPrompt()">Copy Prompt</button>
        </div>
      </div>
    </div>

    <!-- Implementation log ; shows published posts, meta updates, schema injections -->
    <div class="section" id="impl-log-section" style="display:none;margin-top:16px;">
      <div class="section-title">What Was Implemented</div>
      <div id="impl-log-body"></div>
      <div id="impl-log-empty" class="impl-log-empty" style="display:none;">No implementations yet ; run ⚡ Implement to get started.</div>
    </div>

    <!-- GBP Management section -->
    <div class="section" id="gbp-section" style="display:none;margin-top:16px;">
      <div class="section-title" style="display:flex;align-items:center;justify-content:space-between;">
        <span>Google Business Profile</span>
        <div style="display:flex;gap:8px;">
          <span id="gbp-status-pill" style="font-size:10px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;padding:4px 10px;border-radius:4px;background:#f0f0f0;color:#888;"></span>
        </div>
      </div>

      <!-- GBP not linked -->
      <div id="gbp-not-linked" style="display:none;">
        <p style="font-size:12px;color:#888;margin-bottom:16px;">No GBP business linked to this client yet.</p>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          <button onclick="gbpOnboard()" class="save-btn" style="font-size:11px;padding:7px 16px;">+ Onboard Business</button>
        </div>
        <div id="gbp-onboard-form" style="display:none;margin-top:16px;background:#f8f8f8;border:1.5px solid #e0e0e0;border-radius:8px;padding:16px;">
          <label style="font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#888;">Business Name</label>
          <input type="text" id="gbp-f-name" placeholder="e.g. Joe's Plumbing LLC" style="margin-bottom:8px;" />
          <label style="font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#888;">Website</label>
          <input type="text" id="gbp-f-website" placeholder="https://example.com" style="margin-bottom:8px;" />
          <label style="font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#888;">Primary Service</label>
          <input type="text" id="gbp-f-service" placeholder="e.g. plumbing, roofing, landscaping" style="margin-bottom:8px;" />
          <label style="font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#888;">City</label>
          <input type="text" id="gbp-f-city" placeholder="e.g. Charlotte" style="margin-bottom:8px;" />
          <label style="font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#888;">State</label>
          <input type="text" id="gbp-f-state" placeholder="e.g. NC" style="margin-bottom:8px;max-width:100px;" />
          <label style="font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#888;">Phone</label>
          <input type="text" id="gbp-f-phone" placeholder="(555) 123-4567" style="margin-bottom:12px;" />
          <label style="font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#888;">Drive Folder ID <span style="font-weight:400;color:#bbb;">(optional ; for photo pool)</span></label>
          <input type="text" id="gbp-f-drive" placeholder="Google Drive folder ID" style="margin-bottom:12px;" />
          <button onclick="gbpCreateBusiness()" class="save-btn" style="font-size:11px;padding:7px 16px;">Create & Start Research</button>
          <span id="gbp-create-status" style="font-size:11px;color:#888;margin-left:10px;"></span>
        </div>
      </div>

      <!-- GBP linked -->
      <div id="gbp-linked" style="display:none;">
        <div id="gbp-business-info" style="display:flex;gap:16px;flex-wrap:wrap;margin-bottom:16px;padding:12px 16px;background:#f8f8f8;border:1.5px solid #e0e0e0;border-radius:8px;font-size:12px;color:#333;">
        </div>
        <div style="display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap;">
          <button onclick="gbpRunResearch()" class="save-btn" style="font-size:11px;padding:7px 16px;background:#fff;color:#000;border:1.5px solid #000;">Run Research</button>
          <button onclick="gbpGenerateContent()" class="save-btn" style="font-size:11px;padding:7px 16px;background:#fff;color:#000;border:1.5px solid #000;">Generate Content</button>
          <button onclick="gbpGeneratePost()" class="save-btn" style="font-size:11px;padding:7px 16px;background:#fff;color:#000;border:1.5px solid #000;">Generate Post</button>
          <button onclick="gbpPublish()" class="save-btn" style="font-size:11px;padding:7px 16px;">Publish Approved</button>
          <button onclick="gbpRunAudit()" class="save-btn" style="font-size:11px;padding:7px 16px;background:#fff;color:#000;border:1.5px solid #e0e0e0;">Run Audit</button>
        </div>
        <div id="gbp-action-log" style="display:none;background:#0a0a0a;border:1.5px solid #333;border-radius:8px;padding:16px;margin-bottom:16px;font-family:monospace;font-size:11px;color:#00d084;max-height:160px;overflow-y:auto;line-height:1.7;"></div>

        <!-- Settings -->
        <div style="margin-bottom:16px;">
          <label style="font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#888;">Drive Folder ID</label>
          <div style="display:flex;gap:8px;">
            <input type="text" id="gbp-drive-folder" placeholder="Google Drive folder ID for photos" style="flex:1;" />
            <button onclick="gbpSaveDriveFolder()" style="background:#000;color:#fff;border:none;border-radius:6px;padding:7px 14px;font-size:11px;font-weight:700;cursor:pointer;">Save</button>
          </div>
        </div>

        <!-- Drafts -->
        <div style="margin-top:16px;">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
            <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#888;">Content Drafts</div>
            <select id="gbp-draft-filter" onchange="gbpLoadDrafts()" style="font-size:11px;padding:4px 8px;border:1.5px solid #e0e0e0;border-radius:4px;">
              <option value="">All</option>
              <option value="pending">Pending</option>
              <option value="approved">Approved</option>
              <option value="published">Published</option>
              <option value="rejected">Rejected</option>
            </select>
          </div>
          <div id="gbp-drafts-list"></div>
          <div id="gbp-drafts-empty" style="display:none;font-size:12px;color:#aaa;padding:12px 0;">No drafts yet ; run research and content generation first.</div>
        </div>
      </div>
    </div>

    <!-- Writing Guide ; pinned to the bottom of the page because it's long -->
    <div class="section" style="margin-top:16px;">
      <div class="section-title">Writing Guide</div>
      <label>Client-Specific Writing Instructions</label>
      <textarea id="f-writingGuide" rows="8"
        oninput="autosizeTextarea(this)"
        placeholder="Describe the audience, tone, CTA style, brand voice, topics to emphasise, things to avoid, etc. Injected into every article and refresh prompt for this client."
        style="font-size:12px;line-height:1.6;resize:vertical;"></textarea>
      <div class="tag-hint">Layered on top of the global guide in <code>config/writing-guide.md</code>. Example: "Audience is skeptical contractors. Always reference a free 15-min strategy call. Never say 'digital marketing agency'."</div>
    </div>
  </div>

</main>

<script>
  let clients = [];
  let current = null;
  let isNew = false;

  // ── Tag state ──
  const tags = { kw: [], comp: [], recip: [] };

  async function init() {
    const res = await fetch('/api/clients');
    clients = await res.json();
    renderList();
    // Restore client from URL hash on page load/refresh
    const hash = window.location.hash.slice(1);
    if (hash && clients.find((c) => c.id === hash)) {
      editClient(hash);
    }
  }

  // ── List ──────────────────────────────────────────────────────────────────
  function renderList() {
    const grid = document.getElementById('client-grid');
    grid.innerHTML = clients.map((c) => {
      const tagPills = (c.tags || [])
        .map((t) => \`<span class="pill tag-pill" data-tag="\${t}">\${t}</span>\`)
        .join('');
      return \`
      <div class="client-card" data-id="\${c.id}">
        <div class="client-card-name">\${c.name}</div>
        <div class="client-card-domain">\${c.domain}</div>
        <div class="client-card-meta">
          <span class="pill \${c.active !== false ? 'active' : 'inactive'}">\${c.active !== false ? 'Active' : 'Paused'}</span>
          \${tagPills}
          \${(c.targetKeywords||[]).length ? \`<span class="pill has-kw">\${c.targetKeywords.length} keywords</span>\` : ''}
          \${(c.competitors||[]).length ? \`<span class="pill">\${c.competitors.length} competitors</span>\` : ''}
          <span class="pill" id="readiness-card-\${c.id}" style="font-size:10px;color:#999;">…</span>
        </div>
      </div>
    \`;
    }).join('');
    grid.querySelectorAll('.client-card').forEach((card) => {
      card.addEventListener('click', () => editClient(card.dataset.id));
    });
    // Load readiness for each card async
    clients.forEach((c) => {
      fetch(\`/api/clients/\${c.id}/readiness\`)
        .then((r) => r.json())
        .then((data) => {
          const el = document.getElementById(\`readiness-card-\${c.id}\`);
          if (!el) return;
          if (data.ready) {
            el.textContent = '✓ Setup complete';
            el.style.color = '#16a34a';
            el.style.background = '#f0fdf4';
            el.style.border = '1px solid #bbf7d0';
          } else {
            el.textContent = \`\${data.passed}/\${data.total} setup\`;
            el.style.color = '#999';
          }
        })
        .catch(() => {
          const el = document.getElementById(\`readiness-card-\${c.id}\`);
          if (el) el.style.display = 'none';
        });
    });
  }

  // ── Actions dropdown ───────────────────────────────────────────────────────
  function toggleActionsMenu() {
    const menu = document.getElementById('actions-menu');
    menu.style.display = menu.style.display === 'none' ? 'block' : 'none';
  }
  function closeActionsMenu() {
    document.getElementById('actions-menu').style.display = 'none';
  }
  // Close dropdown when clicking outside
  document.addEventListener('click', (e) => {
    const wrap = document.getElementById('actions-dropdown-wrap');
    if (wrap && !wrap.contains(e.target)) closeActionsMenu();
  });

  function showList() {
    window.location.hash = '';
    document.getElementById('list-view').style.display = 'block';
    document.getElementById('edit-view').style.display = 'none';
    current = null;
    isNew = false;
  }

  // ── New client ─────────────────────────────────────────────────────────────
  function startNewClient() {
    isNew = true;
    current = null;

    document.getElementById('list-view').style.display = 'none';
    document.getElementById('edit-view').style.display = 'block';
    document.getElementById('identity-section').style.display = 'block';

    document.getElementById('edit-name').textContent = 'New Client';
    document.getElementById('edit-domain').textContent = '';
    document.getElementById('save-btn').textContent = 'Create Client';

    // Clear identity fields
    document.getElementById('f-name').value = '';
    document.getElementById('f-id').value = '';
    document.getElementById('f-domain').value = '';

    // Reset all form fields to defaults
    setActive(false); // new clients start inactive
    document.getElementById('f-businessDescription').value = '';
    document.getElementById('f-reviewRecipient').value = '';
    document.getElementById('f-tags').value = '';
    document.getElementById('f-gscProperty').value = '';
    document.getElementById('f-ahrefsTargetCountry').value = 'us';
    document.getElementById('f-locationCode').value = '2840';
    document.getElementById('f-contentCalendarArticles').value = '8';
    document.getElementById('f-gbpLocationName').value = '';

    const pc = '#000000', ac = '#ffffff';
    document.getElementById('f-primaryColor').value = pc;
    document.getElementById('f-accentColor').value = ac;
    document.getElementById('swatch-primary').style.background = pc;
    document.getElementById('swatch-accent').style.background = ac;
    document.getElementById('picker-primary').value = pc;
    document.getElementById('picker-accent').value = ac;

    tags.kw = []; tags.comp = []; tags.recip = [];
    renderTags('kw'); renderTags('comp'); renderTags('recip');

    document.getElementById('save-status').textContent = '';
    document.getElementById('save-status').className = 'save-status';

    // Reset writing guide + site type
    document.getElementById('f-writingGuide').value = '';
    setSiteType('none');
    document.getElementById('f-nextjs-repoPath').value = '';
    document.getElementById('f-nextjs-githubRepo').value = '';
    document.getElementById('f-wp-url').value = '';
    document.getElementById('f-wp-username').value = '';
    document.getElementById('f-wp-appPassword').value = '';
    document.getElementById('f-wp-authorId').value = '1';

    // Hide view report + implement buttons for new clients
    document.getElementById('view-report-btn').style.display = 'none';
    document.getElementById('implement-btn').style.display = 'none';
    document.getElementById('implement-force-btn').style.display = 'none';

    // Reset regen log
    document.getElementById('regen-log').style.display = 'none';
    document.getElementById('regen-log').innerHTML = '';
    document.getElementById('regen-btn').disabled = false;
    document.getElementById('regen-btn').textContent = '⟳ Regenerate';

    // Reset implement log
    document.getElementById('implement-log').style.display = 'none';
    document.getElementById('implement-log').innerHTML = '';

    // Hide tasks, calendar, + impl log sections for new clients
    document.getElementById('tasks-section').style.display = 'none';
    document.getElementById('tasks-list').innerHTML = '';
    document.getElementById('calendar-section').style.display = 'none';
    document.getElementById('calendar-list').innerHTML = '';
    document.getElementById('impl-log-section').style.display = 'none';
    document.getElementById('impl-log-body').innerHTML = '';
  }

  async function runPipeline() {
    if (!current) return;
    const btn = document.getElementById('run-btn');
    const log = document.getElementById('run-log');
    btn.disabled = true;
    btn.textContent = 'Running...';
    log.innerHTML = '';
    log.style.display = 'block';

    const addLine = (msg) => {
      log.innerHTML += \`<div>\${msg}</div>\`;
      log.scrollTop = log.scrollHeight;
    };

    try {
      const res = await fetch(\`/api/clients/\${current.id}/run\`, { method: 'POST' });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\\n');
        buf = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          try {
            const payload = JSON.parse(line.slice(5).trim());
            if (payload.msg) addLine(payload.msg);
            if (payload.done) {
              btn.disabled = false;
              if (!payload.error) {
                btn.textContent = '✓ Done';
                btn.style.background = '#00a854';
                document.getElementById('view-report-btn').style.display = '';
                document.getElementById('view-report-btn').href = \`/api/clients/\${current.id}/report?t=\${Date.now()}\`;
                const lastRunLabel = document.getElementById('last-run-label');
                if (lastRunLabel) {
                  const now = new Date();
                  const m = now.getMonth() + 1, d = now.getDate(), y = String(now.getFullYear()).slice(-2);
                  lastRunLabel.textContent = \`Last run: \${m}.\${d}.\${y}\`;
                  lastRunLabel.style.display = 'block';
                }
              } else {
                btn.textContent = '▶ Run Pipeline';
                btn.style.background = '#000';
              }
            }
          } catch {}
        }
      }
    } catch (err) {
      addLine(\`✗ \${err.message}\`);
      btn.disabled = false;
      btn.textContent = '▶ Run Pipeline';
      btn.style.background = '#000';
    }
  }

  async function regenerateReport() {
    if (!current) return;
    const btn = document.getElementById('regen-btn');
    const log = document.getElementById('regen-log');
    btn.disabled = true;
    btn.textContent = 'Running...';
    log.innerHTML = '';
    log.style.display = 'block';

    const addLine = (msg) => {
      log.innerHTML += \`<div>\${msg}</div>\`;
      log.scrollTop = log.scrollHeight;
    };

    try {
      const res = await fetch(\`/api/clients/\${current.id}/regenerate\`, { method: 'POST' });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\\n');
        buf = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          try {
            const payload = JSON.parse(line.slice(5).trim());
            if (payload.msg) addLine(payload.msg);
            if (payload.done) {
              if (!payload.error) {
                btn.textContent = '✓ Done';
                document.getElementById('view-report-btn').href = \`/api/clients/\${current.id}/report?t=\${Date.now()}\`;
                // Re-check status to show implement badge
                fetch(\`/api/clients/\${current.id}/status\`)
                  .then((r) => r.json())
                  .then((status) => {
                    const badge = document.getElementById('implement-badge');
                    if (badge) badge.style.display = status.hasPendingImplementable ? 'block' : 'none';
                  });
              } else {
                btn.disabled = false;
                btn.textContent = '⟳ Regenerate';
              }
            }
          } catch {}
        }
      }
    } catch (err) {
      addLine(\`✗ \${err.message}\`);
      btn.disabled = false;
      btn.textContent = '⟳ Regenerate';
    }
  }

  async function implementSEO(force = false) {
    if (!current) return;
    const btn = document.getElementById('implement-btn');
    const forceBtn = document.getElementById('implement-force-btn');
    const log = document.getElementById('implement-log');
    btn.disabled = true;
    if (forceBtn) forceBtn.disabled = true;
    btn.textContent = 'Running...';
    log.innerHTML = '';
    log.style.display = 'block';

    const addLine = (msg) => {
      log.innerHTML += \`<div>\${msg}</div>\`;
      log.scrollTop = log.scrollHeight;
    };

    try {
      const forceFlag = force ? '?force=1' : '';
      const res = await fetch(\`/api/clients/\${current.id}/implement\${forceFlag}\`, { method: 'POST' });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\\n');
        buf = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          try {
            const payload = JSON.parse(line.slice(5).trim());
            if (payload.msg) addLine(payload.msg);
            if (payload.done) {
              btn.disabled = false;
              btn.textContent = payload.error ? '⚡ Implement' : '✓ Done ; live on Vercel';
              if (!payload.error) {
                btn.style.background = '#00a854';
                const badge = document.getElementById('implement-badge');
                if (badge) badge.style.display = 'none';
              }
            }
          } catch {}
        }
      }
    } catch (err) {
      addLine(\`✗ \${err.message}\`);
      btn.disabled = false;
      btn.textContent = '⚡ Implement';
    }
  }

  const SITE_TYPE_HINTS = {
    none:      'No automated implementation configured. The ⚡ Implement button will be hidden.',
    nextjs:    'Posts will be written directly to the Next.js repo as page.tsx files. No external credentials needed.',
    wordpress: 'Content and meta updates will be pushed to WordPress via the REST API using an Application Password.',
  };

  function setSiteType(type) {
    // Update button states
    document.querySelectorAll('.site-type-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.type === type);
    });
    // Show/hide field panels
    document.getElementById('impl-nextjs').style.display    = type === 'nextjs'    ? 'block' : 'none';
    document.getElementById('impl-wordpress').style.display = type === 'wordpress' ? 'block' : 'none';
    // Update hint
    document.getElementById('site-type-hint').textContent = SITE_TYPE_HINTS[type] || '';
    // Store current type on the section so save() can read it
    document.getElementById('site-type-buttons').dataset.current = type;
    // Update implement button visibility ; show if site is configured OR if a report exists
    const implBtn = document.getElementById('implement-btn');
    if (implBtn && type !== 'none') implBtn.style.display = 'inline-block';
    const forceBtn = document.getElementById('implement-force-btn');
    if (forceBtn && type !== 'none') forceBtn.style.display = 'inline-block';
  }

  // Returns { nextjs, wordpress } (or undefined for each) based on current site type selection
  function buildImplPayload() {
    const type = document.getElementById('site-type-buttons').dataset.current || 'none';
    if (type === 'nextjs') {
      const repoPath   = document.getElementById('f-nextjs-repoPath').value.trim();
      const githubRepo = document.getElementById('f-nextjs-githubRepo').value.trim();
      const nextjs = {};
      if (githubRepo) nextjs.githubRepo = githubRepo;
      if (repoPath)   nextjs.repoPath   = repoPath;
      return { nextjs: Object.keys(nextjs).length ? nextjs : undefined, wordpress: undefined };
    }
    if (type === 'wordpress') {
      const url = document.getElementById('f-wp-url').value.trim();
      return {
        nextjs: undefined,
        wordpress: url ? {
          url,
          username: document.getElementById('f-wp-username').value.trim(),
          appPassword: document.getElementById('f-wp-appPassword').value.trim(),
          defaultAuthorId: parseInt(document.getElementById('f-wp-authorId').value, 10) || 1,
        } : undefined,
      };
    }
    return { nextjs: undefined, wordpress: undefined };
  }

  function toggleWpPassword() {
    const input = document.getElementById('f-wp-appPassword');
    const btn = document.getElementById('wp-pw-toggle');
    if (input.type === 'password') {
      input.type = 'text';
      btn.textContent = 'Hide';
    } else {
      input.type = 'password';
      btn.textContent = 'Show';
    }
  }

  function autoSlug() {
    const name = document.getElementById('f-name').value;
    const slug = name.toLowerCase().trim()
      .replace(/[^a-z0-9\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    document.getElementById('f-id').value = slug;
    // Update header
    document.getElementById('edit-name').textContent = name || 'New Client';
  }

  function autoDomain() {
    const domain = document.getElementById('f-domain').value.trim();
    document.getElementById('edit-domain').textContent = domain;
    // Auto-fill GSC property if empty
    const gsc = document.getElementById('f-gscProperty');
    if (!gsc.value && domain) {
      gsc.value = \`https://\${domain}/\`;
    }
  }

  // ── Task completion ────────────────────────────────────────────────────────
  const STATUS_CYCLE = ['not-started', 'in-progress', 'completed'];
  const STATUS_LABELS = { 'not-started': '○ Not Started', 'in-progress': '◑ In Progress', 'completed': '✓ Completed' };

  async function loadTasksForClient(clientId) {
    const section = document.getElementById('tasks-section');
    const listEl  = document.getElementById('tasks-list');
    const emptyEl = document.getElementById('tasks-empty');
    const monthEl = document.getElementById('tasks-month-label');

    try {
      const res = await fetch(\`/api/tasks/\${clientId}\`);
      const data = await res.json();
      const months = Object.keys(data.months || {}).sort().reverse();

      if (!months.length) {
        section.style.display = 'block';
        listEl.innerHTML = '';
        emptyEl.style.display = 'block';
        monthEl.textContent = '';
        return;
      }

      // Show most recent month
      const month = months[0];
      const tasks = data.months[month].tasks || [];
      monthEl.textContent = \`\${month} ; \${tasks.length} tasks\`;

      listEl.innerHTML = tasks.map((t) => \`
        <div class="task-row" data-task-id="\${t.id}">
          <div class="task-priority-dot \${t.priority || 'medium'}"></div>
          <div class="task-text">
            <div class="task-text-main">\${t.task}\${t.carriedFrom ? \` <span class="task-carried-tag">↻ from \${t.carriedFrom}</span>\` : ''}</div>
            <div class="task-text-rationale">\${t.rationale || ''}</div>
          </div>
          <span class="task-impl-tag \${t.implementable ? 'auto' : 'manual'}">\${t.implementable ? 'Auto' : 'Manual'}</span>
          \${!t.implementable ? \`<button class="task-instructions-btn" onclick="getTaskInstructions('\${clientId}', \${JSON.stringify(t.task).replace(/'/g,"&#39;")}, \${JSON.stringify(t.rationale || '').replace(/'/g,"&#39;")}, this)">📋 Get Instructions</button>\` : ''}
          <button class="task-status-btn \${t.status || 'not-started'}"
            onclick="cycleTaskStatus('\${clientId}', '\${month}', '\${t.id}', this)">
            \${STATUS_LABELS[t.status || 'not-started']}
          </button>
        </div>
      \`).join('');

      emptyEl.style.display = 'none';
      section.style.display = 'block';
    } catch (err) {
      console.error('Failed to load tasks:', err);
    }
  }

  async function cycleTaskStatus(clientId, month, taskId, btn) {
    const current = STATUS_CYCLE.find((s) => btn.classList.contains(s)) || 'not-started';
    const next = STATUS_CYCLE[(STATUS_CYCLE.indexOf(current) + 1) % STATUS_CYCLE.length];

    btn.classList.remove(...STATUS_CYCLE);
    btn.classList.add(next);
    btn.textContent = STATUS_LABELS[next];

    try {
      await fetch(\`/api/tasks/\${clientId}/\${month}/\${taskId}\`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: next, method: 'manual' }),
      });
    } catch (err) {
      console.error('Failed to save task status:', err);
    }
  }

  // ── Content Calendar ──────────────────────────────────────────────────────
  const CAL_STATUS = {
    pending:        { label: 'Scheduled',  bg: 'rgba(37,99,235,0.08)', color: '#2563eb' },
    pending_review: { label: 'In Review',  bg: 'rgba(245,158,11,0.1)', color: '#d97706' },
    published:      { label: 'Published',  bg: 'rgba(45,138,69,0.1)',  color: '#2D8A45' },
    error:          { label: 'Error',      bg: 'rgba(220,38,38,0.1)',  color: '#dc2626' },
  };

  async function loadContentCalendar(clientId) {
    const section = document.getElementById('calendar-section');
    const listEl  = document.getElementById('calendar-list');
    const emptyEl = document.getElementById('calendar-empty');
    const monthEl = document.getElementById('calendar-month-label');

    try {
      const res = await fetch(\`/api/content-schedule/\${clientId}\`);
      const data = await res.json();
      const posts = data.posts || [];

      if (!posts.length) {
        section.style.display = 'block';
        listEl.innerHTML = '';
        emptyEl.style.display = 'block';
        monthEl.textContent = '';
        return;
      }

      monthEl.textContent = \`\${data.monthLabel || ''} ; \${posts.length} articles\`;

      listEl.innerHTML = posts.map((p) => {
        const st = CAL_STATUS[p.status] || CAL_STATUS.pending;
        const d = new Date(p.publishDate + 'T00:00:00');
        const dateStr = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
        const isLive = p.status === 'published';
        return \`
          <div style="display:flex;align-items:center;gap:14px;padding:12px 0;border-bottom:1px solid rgba(0,0,0,0.06);">
            <div style="min-width:90px;font-size:12px;font-weight:700;color:#2563eb;letter-spacing:0.02em;">\${dateStr}</div>
            <div style="flex:1;">
              <div style="font-size:13px;font-weight:600;color:#111;margin-bottom:2px;">\${p.title}</div>
              \${isLive ? \`<a href="\${p.url}" target="_blank" style="font-size:11px;color:#2563eb;text-decoration:none;">\${p.url}</a>\` : ''}
            </div>
            <span style="font-size:10px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:\${st.color};background:\${st.bg};padding:3px 8px;border-radius:100px;white-space:nowrap;">\${st.label}</span>
          </div>
        \`;
      }).join('');

      emptyEl.style.display = 'none';
      section.style.display = 'block';
    } catch (err) {
      console.error('Failed to load content calendar:', err);
    }
  }

  // ── Implementation log ────────────────────────────────────────────────────
  async function loadImplementLog(clientId) {
    const section = document.getElementById('impl-log-section');
    const bodyEl  = document.getElementById('impl-log-body');
    const emptyEl = document.getElementById('impl-log-empty');

    section.style.display = 'block';
    bodyEl.innerHTML = '';
    emptyEl.style.display = 'none';

    try {
      const res = await fetch(\`/api/clients/\${clientId}/implement-log\`);
      const data = await res.json();
      const { posts = [], metaUpdates = [], schemaInjections = [], refreshes = [], completedTasks = [], completedTasksMonth = null } = data;

      const total = posts.length + metaUpdates.length + schemaInjections.length + refreshes.length + completedTasks.length;

      if (total === 0) {
        emptyEl.style.display = 'block';
        return;
      }

      let html = '';

      if (completedTasks.length) {
        html += \`<div class="impl-group-heading">Completed Tasks (\${completedTasks.length})\${completedTasksMonth ? \` ; \${completedTasksMonth}\` : ''}</div>\`;
        html += completedTasks.map((t) => {
          const method = t.completedBy === 'auto' ? 'Auto' : 'Manual';
          const when = t.completedAt || '';
          return \`
          <div class="impl-post-row">
            <div class="impl-post-title">\${t.task || ';'}</div>
            <div class="impl-post-meta">
              <span class="impl-tag \${t.completedBy === 'auto' ? 'updated' : 'month'}">\${method}</span>
              \${when ? \`<span class="impl-tag month">\${when}</span>\` : ''}
              \${t.carriedFrom ? \`<span class="impl-tag kw">↻ from \${t.carriedFrom}</span>\` : ''}
            </div>
          </div>
          \`;
        }).join('');
      }

      if (posts.length) {
        html += \`<div class="impl-group-heading">Published Posts (\${posts.length})</div>\`;
        html += posts.map((p) => \`
          <div class="impl-post-row">
            <div class="impl-post-title">\${p.h1 || p.title || p.targetKeyword || ';'}</div>
            <div class="impl-post-meta">
              <span class="impl-tag month">\${p.month}</span>
              \${p.targetKeyword ? \`<span class="impl-tag kw">\${p.targetKeyword}</span>\` : ''}
              <span class="impl-tag \${p.status}">\${p.status}</span>
              \${p.url ? \`<a href="\${p.url}" target="_blank" class="impl-link">↗ View</a>\` : ''}
              \${p.wpEditUrl ? \`<a href="\${p.wpEditUrl}" target="_blank" class="impl-link">✎ Draft</a>\` : ''}
            </div>
          </div>
        \`).join('');
      }

      if (refreshes.length) {
        html += \`<div class="impl-group-heading">Refreshed Posts (\${refreshes.length})</div>\`;
        html += refreshes.map((r) => \`
          <div class="impl-post-row">
            <div class="impl-post-title">\${r.h1 || r.url || ';'}</div>
            <div class="impl-post-meta">
              <span class="impl-tag month">\${r.month}</span>
              <span class="impl-tag refreshed">refreshed</span>
              \${r.url ? \`<a href="\${r.url}" target="_blank" class="impl-link">↗ View</a>\` : ''}
            </div>
          </div>
        \`).join('');
      }

      if (metaUpdates.length) {
        html += \`<div class="impl-group-heading">Meta Updates (\${metaUpdates.length})</div>\`;
        html += metaUpdates.map((m) => \`
          <div class="impl-post-row">
            <div class="impl-post-title">\${m.url}</div>
            <div class="impl-post-meta">
              <span class="impl-tag month">\${m.month}</span>
              <span class="impl-tag updated">updated</span>
            </div>
          </div>
        \`).join('');
      }

      if (schemaInjections.length) {
        html += \`<div class="impl-group-heading">Schema Injected (\${schemaInjections.length})</div>\`;
        html += schemaInjections.map((s) => \`
          <div class="impl-post-row">
            <div class="impl-post-title">\${s.type}\${s.targetPage ? \` ; \${s.targetPage}\` : ''}</div>
            <div class="impl-post-meta">
              <span class="impl-tag month">\${s.month}</span>
              <span class="impl-tag \${s.status}">\${s.status}</span>
            </div>
          </div>
        \`).join('');
      }

      bodyEl.innerHTML = html;
    } catch (err) {
      console.error('Failed to load implement log:', err);
    }
  }

  // ── Edit ──────────────────────────────────────────────────────────────────
  function editClient(id) {
    isNew = false;
    current = clients.find((c) => c.id === id);
    if (!current) return;

    window.location.hash = id;
    document.getElementById('list-view').style.display = 'none';
    document.getElementById('edit-view').style.display = 'block';
    document.getElementById('identity-section').style.display = 'none';
    document.getElementById('save-btn').textContent = 'Save Changes';

    document.getElementById('edit-name').textContent = current.name;
    document.getElementById('edit-domain').textContent = current.domain;

    setActive(current.active !== false);

    document.getElementById('f-businessDescription').value = current.businessDescription || '';
    autosizeTextarea(document.getElementById('f-businessDescription'));
    document.getElementById('f-reviewRecipient').value = current.reviewRecipient || '';
    document.getElementById('f-tags').value = (current.tags || []).join(', ');
    document.getElementById('f-gscProperty').value = current.gscProperty || '';
    document.getElementById('f-ahrefsTargetCountry').value = current.ahrefsTargetCountry || 'us';
    document.getElementById('f-locationCode').value = current.locationCode || 2840;
    document.getElementById('f-contentCalendarArticles').value = current.contentCalendarArticles || 8;
    document.getElementById('f-gbpLocationName').value = current.gbp?.locationName || '';

    const pc = current.branding?.primaryColor || '#000000';
    const ac = current.branding?.accentColor || '#FF0000';
    document.getElementById('f-primaryColor').value = pc;
    document.getElementById('f-accentColor').value = ac;
    document.getElementById('swatch-primary').style.background = pc;
    document.getElementById('swatch-accent').style.background = ac;
    document.getElementById('picker-primary').value = pc;
    document.getElementById('picker-accent').value = ac;

    tags.kw = [...(current.targetKeywords || [])];
    tags.comp = [...(current.competitors || [])];
    tags.recip = [...(current.reportRecipients || [])];
    renderTags('kw'); renderTags('comp'); renderTags('recip');

    document.getElementById('save-status').textContent = '';
    document.getElementById('save-status').className = 'save-status';

    // Show view report button
    const viewBtn = document.getElementById('view-report-btn');
    viewBtn.href = \`/api/clients/\${current.id}/report\`;
    viewBtn.style.display = 'inline-block';

    // Populate WordPress fields
    document.getElementById('f-writingGuide').value = current.writingGuide || '';
    autosizeTextarea(document.getElementById('f-writingGuide'));

    // Detect site type and populate relevant fields
    if (current.nextjs?.repoPath || current.nextjs?.githubRepo) {
      setSiteType('nextjs');
      document.getElementById('f-nextjs-repoPath').value = current.nextjs.repoPath || '';
      document.getElementById('f-nextjs-githubRepo').value = current.nextjs.githubRepo || '';
    } else if (current.wordpress?.url) {
      setSiteType('wordpress');
      document.getElementById('f-wp-url').value = current.wordpress.url;
      document.getElementById('f-wp-username').value = current.wordpress.username || '';
      document.getElementById('f-wp-appPassword').value = current.wordpress.appPassword || '';
      document.getElementById('f-wp-authorId').value = current.wordpress.defaultAuthorId || 1;
    } else {
      setSiteType('none');
    }

    // Reset regen log
    document.getElementById('regen-log').style.display = 'none';
    document.getElementById('regen-log').innerHTML = '';
    document.getElementById('regen-btn').disabled = false;
    document.getElementById('regen-btn').textContent = '⟳ Regenerate';

    // Reset implement log
    document.getElementById('implement-log').style.display = 'none';
    document.getElementById('implement-log').innerHTML = '';
    document.getElementById('implement-btn').disabled = false;
    document.getElementById('implement-btn').textContent = '⚡ Implement';

    // Check status: pending implementation + last pipeline run
    fetch(\`/api/clients/\${current.id}/status\`)
      .then((r) => r.json())
      .then((status) => {
        const badge = document.getElementById('implement-badge');
        if (badge) badge.style.display = status.hasPendingImplementable ? 'block' : 'none';

        const lastRunLabel = document.getElementById('last-run-label');
        if (lastRunLabel) {
          lastRunLabel.textContent = status.lastRun ? \`Last run: \${status.lastRun}\` : 'Never run';
          lastRunLabel.style.display = 'block';
        }
      })
      .catch(() => {});

    // Check readiness (GSC key, GitHub repo, description, keywords, recipients)
    document.getElementById('readiness-dots').innerHTML = '';
    document.getElementById('readiness-score').textContent = '…';
    document.getElementById('readiness-pill').style.borderColor = '#e0e0e0';
    fetch(\`/api/clients/\${current.id}/readiness\`)
      .then((r) => r.json())
      .then((data) => {
        const LABELS = {
          gscKey:              'GSC service account key',
          githubRepo:          'GitHub repo',
          businessDescription: 'Business description',
          keywords:            'Target keywords',
          recipients:          'Report email recipients',
        };
        const dots = Object.entries(data.checks)
          .map(([k, ok]) => \`<span title="\${LABELS[k]}: \${ok ? '✓ configured' : '✗ missing'}" style="display:inline-block;width:8px;height:8px;border-radius:50%;background:\${ok ? '#22c55e' : '#e0e0e0'};cursor:help;flex-shrink:0;"></span>\`)
          .join('');
        document.getElementById('readiness-dots').innerHTML = dots;
        const score = document.getElementById('readiness-score');
        const pill  = document.getElementById('readiness-pill');
        score.textContent = data.ready ? 'Ready' : \`\${data.passed}/\${data.total} ready\`;
        score.style.color = data.ready ? '#16a34a' : '#999';
        pill.style.borderColor = data.ready ? '#22c55e' : '#e0e0e0';
      })
      .catch(() => {});

    // Load task completion UI, content calendar, implementation log, + GBP
    loadTasksForClient(current.id);
    loadContentCalendar(current.id);
    loadImplementLog(current.id);
    loadGBPSection(current);

    // Reset GBP action log
    document.getElementById('gbp-action-log').style.display = 'none';
    document.getElementById('gbp-action-log').textContent = '';
  }

  // ── Active toggle ──────────────────────────────────────────────────────────
  let isActive = true;
  function setActive(val) {
    isActive = val;
    document.getElementById('toggle-dot').className = 'toggle-dot' + (val ? ' on' : '');
    document.getElementById('toggle-label').textContent = val ? 'Active' : 'Paused';
  }
  function toggleActive() { setActive(!isActive); }

  // ── Tag inputs ─────────────────────────────────────────────────────────────
  const tagConfig = {
    kw:    { container: 'kw-tags',    input: 'kw-input',    cls: 'tag-kw' },
    comp:  { container: 'comp-tags',  input: 'comp-input',  cls: 'tag-comp' },
    recip: { container: 'recip-tags', input: 'recip-input', cls: '' },
  };

  function renderTags(key) {
    const { container, cls } = tagConfig[key];
    document.getElementById(container).innerHTML = tags[key].map((t, i) => \`
      <span class="tag \${cls}">\${t}<span class="tag-remove" onclick="removeTag('\${key}',\${i})">×</span></span>
    \`).join('');
  }

  function removeTag(key, idx) {
    tags[key].splice(idx, 1);
    renderTags(key);
  }

  function autosizeTextarea(el) {
    if (!el) return;
    // Reset to auto so scrollHeight reflects actual content (not previous size)
    el.style.height = 'auto';
    // Add a tiny fudge factor to avoid an unnecessary scrollbar
    el.style.height = (el.scrollHeight + 2) + 'px';
  }

  function setupTagInput(key) {
    const input = document.getElementById(tagConfig[key].input);
    input.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ',') && input.value.trim()) {
        e.preventDefault();
        const val = input.value.trim().replace(/,$/, '');
        if (val && !tags[key].includes(val)) {
          tags[key].push(val);
          renderTags(key);
        }
        input.value = '';
      } else if (e.key === 'Backspace' && !input.value && tags[key].length) {
        tags[key].pop();
        renderTags(key);
      }
    });
    // Allow pasting comma-separated values
    input.addEventListener('paste', (e) => {
      e.preventDefault();
      const pasted = (e.clipboardData || window.clipboardData).getData('text');
      pasted.split(/[,\\n]+/).map(s => s.trim()).filter(Boolean).forEach(val => {
        if (!tags[key].includes(val)) tags[key].push(val);
      });
      renderTags(key);
      input.value = '';
    });
  }

  // ── Color swatches ──────────────────────────────────────────────────────────
  function syncSwatch(which) {
    const val = document.getElementById(\`f-\${which}Color\`).value;
    if (/^#[0-9a-f]{6}$/i.test(val)) {
      document.getElementById(\`swatch-\${which}\`).style.background = val;
      document.getElementById(\`picker-\${which}\`).value = val;
    }
  }

  function syncFromPicker(which) {
    const val = document.getElementById(\`picker-\${which}\`).value;
    document.getElementById(\`f-\${which}Color\`).value = val;
    document.getElementById(\`swatch-\${which}\`).style.background = val;
  }

  // ── Save dispatcher ────────────────────────────────────────────────────────
  function handleSave() {
    if (isNew) saveNew();
    else save();
  }

  // ── Create new client ──────────────────────────────────────────────────────
  async function saveNew() {
    const btn = document.getElementById('save-btn');
    const status = document.getElementById('save-status');
    btn.disabled = true;
    status.textContent = 'Creating…';
    status.className = 'save-status';

    const name = document.getElementById('f-name').value.trim();
    const id   = document.getElementById('f-id').value.trim();
    const domain = document.getElementById('f-domain').value.trim();

    if (!name || !id || !domain) {
      status.textContent = '✗ Name, ID, and domain are required';
      status.className = 'save-status error';
      btn.disabled = false;
      return;
    }

    const payload = {
      id,
      name,
      domain,
      gscProperty: document.getElementById('f-gscProperty').value.trim() || \`https://\${domain}/\`,
      businessDescription: document.getElementById('f-businessDescription').value.trim(),
      targetKeywords: tags.kw,
      competitors: tags.comp,
      reportRecipients: tags.recip,
      reviewRecipient: document.getElementById('f-reviewRecipient').value.trim(),
      tags: (document.getElementById('f-tags').value || '').split(',').map((t) => t.trim()).filter(Boolean),
      ahrefsTargetCountry: document.getElementById('f-ahrefsTargetCountry').value.trim() || 'us',
      locationCode: parseInt(document.getElementById('f-locationCode').value, 10) || 2840,
      contentCalendarArticles: parseInt(document.getElementById('f-contentCalendarArticles').value, 10) || 8,
      branding: {
        primaryColor: document.getElementById('f-primaryColor').value.trim(),
        accentColor: document.getElementById('f-accentColor').value.trim(),
      },
      writingGuide: document.getElementById('f-writingGuide').value.trim() || undefined,
      ...buildImplPayload(),
      gbp: (() => { const l = document.getElementById('f-gbpLocationName').value.trim(); return l ? { locationName: l } : undefined; })(),
      active: isActive,
    };

    try {
      const res = await fetch('/api/clients', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);

      // Update local state and switch to edit mode for the new client
      clients.push(data.client);
      isNew = false;
      current = data.client;
      document.getElementById('identity-section').style.display = 'none';
      document.getElementById('save-btn').textContent = 'Save Changes';
      document.getElementById('edit-name').textContent = data.client.name;
      document.getElementById('edit-domain').textContent = data.client.domain;
      renderList();
      status.textContent = '✓ Client created';
      status.className = 'save-status saved';
    } catch (err) {
      status.textContent = '✗ ' + err.message;
      status.className = 'save-status error';
    } finally {
      btn.disabled = false;
    }
  }

  // ── Save (edit existing) ───────────────────────────────────────────────────
  async function save() {
    const btn = document.getElementById('save-btn');
    const status = document.getElementById('save-status');
    btn.disabled = true;
    status.textContent = 'Saving…';
    status.className = 'save-status';

    const payload = {
      businessDescription: document.getElementById('f-businessDescription').value.trim(),
      targetKeywords: tags.kw,
      competitors: tags.comp,
      reportRecipients: tags.recip,
      reviewRecipient: document.getElementById('f-reviewRecipient').value.trim(),
      tags: (document.getElementById('f-tags').value || '').split(',').map((t) => t.trim()).filter(Boolean),
      gscProperty: document.getElementById('f-gscProperty').value.trim(),
      ahrefsTargetCountry: document.getElementById('f-ahrefsTargetCountry').value.trim(),
      locationCode: parseInt(document.getElementById('f-locationCode').value, 10) || 2840,
      contentCalendarArticles: parseInt(document.getElementById('f-contentCalendarArticles').value, 10) || 8,
      branding: {
        ...(current.branding || {}),
        primaryColor: document.getElementById('f-primaryColor').value.trim(),
        accentColor: document.getElementById('f-accentColor').value.trim(),
      },
      writingGuide: document.getElementById('f-writingGuide').value.trim() || undefined,
      ...buildImplPayload(),
      gbp: (() => { const l = document.getElementById('f-gbpLocationName').value.trim(); return l ? { locationName: l } : undefined; })(),
      active: isActive,
    };

    try {
      const res = await fetch(\`/api/clients/\${current.id}\`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error((await res.json()).error);
      // Refresh local state
      const idx = clients.findIndex(c => c.id === current.id);
      clients[idx] = { ...clients[idx], ...payload };
      current = clients[idx];
      status.textContent = '✓ Saved';
      status.className = 'save-status saved';
    } catch (err) {
      status.textContent = '✗ ' + err.message;
      status.className = 'save-status error';
    } finally {
      btn.disabled = false;
    }
  }

  // ── Claude Code prompt modal ───────────────────────────────────────────────
  let promptFullText = '';

  async function getTaskInstructions(clientId, task, rationale, btn) {
    const client = clients.find((c) => c.id === clientId);
    if (!client) return;

    btn.disabled = true;
    btn.textContent = 'Generating…';

    promptFullText = '';
    document.getElementById('prompt-modal-title').textContent = task.slice(0, 72) + (task.length > 72 ? '…' : '');
    document.getElementById('prompt-output').textContent = '';
    document.getElementById('prompt-output').innerHTML = '<span class="prompt-generating">Generating Claude Code instructions…</span>';
    document.getElementById('prompt-copy-hint').textContent = 'Paste this directly into a Claude Code terminal session';
    document.getElementById('prompt-modal-overlay').classList.add('open');

    try {
      const res = await fetch(\`/api/clients/\${clientId}/task-prompt\`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          task,
          rationale,
          clientName: client.name,
          domain: client.domain,
          businessDescription: client.businessDescription || '',
        }),
      });

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let started = false;

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\\n');
        buf = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          try {
            const payload = JSON.parse(line.slice(5).trim());
            if (payload.error) {
              document.getElementById('prompt-output').textContent = '✗ Error: ' + payload.error;
              break;
            }
            if (payload.chunk) {
              if (!started) {
                document.getElementById('prompt-output').textContent = '';
                started = true;
              }
              promptFullText += payload.chunk;
              document.getElementById('prompt-output').textContent = promptFullText;
            }
          } catch {}
        }
      }
    } catch (err) {
      document.getElementById('prompt-output').textContent = '✗ ' + err.message;
    } finally {
      btn.disabled = false;
      btn.textContent = '📋 Get Instructions';
    }
  }

  function closePromptModal(e) {
    if (e && e.target !== document.getElementById('prompt-modal-overlay')) return;
    document.getElementById('prompt-modal-overlay').classList.remove('open');
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') document.getElementById('prompt-modal-overlay').classList.remove('open');
  });

  async function copyPrompt() {
    if (!promptFullText) return;
    try {
      await navigator.clipboard.writeText(promptFullText);
      const btn = document.getElementById('prompt-copy-btn');
      btn.textContent = '✓ Copied!';
      btn.style.background = '#00a854';
      setTimeout(() => { btn.textContent = 'Copy Prompt'; btn.style.background = '#000'; }, 2000);
    } catch {
      document.getElementById('prompt-copy-hint').textContent = 'Select all text above and copy manually (Cmd+A, Cmd+C)';
    }
  }

  // ── GBP Management ─────────────────────────────────────────────────────────
  let gbpBusinessId = null;
  let gbpDrafts = [];

  function gbpShowError(msg) {
    const section = document.getElementById('gbp-section');
    section.style.display = 'block';
    document.getElementById('gbp-not-linked').style.display = 'none';
    document.getElementById('gbp-linked').style.display = 'none';
    let banner = document.getElementById('gbp-error-banner');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'gbp-error-banner';
      banner.style.cssText = 'margin:12px 0;padding:12px 16px;background:#fde8e8;border:1.5px solid #fca5a5;border-radius:8px;color:#991b1b;font-size:12px;';
      section.appendChild(banner);
    }
    banner.style.display = 'block';
    banner.textContent = 'GBP agent error: ' + msg;
    document.getElementById('gbp-status-pill').textContent = 'Error';
    document.getElementById('gbp-status-pill').style.background = '#fde8e8';
    document.getElementById('gbp-status-pill').style.color = '#991b1b';
  }

  function gbpClearError() {
    const banner = document.getElementById('gbp-error-banner');
    if (banner) banner.style.display = 'none';
  }

  function gbpNorm(s) {
    return (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  function gbpMatchBusiness(businesses, client) {
    if (client.gbpBusinessId) {
      const explicit = businesses.find(b => b.id === client.gbpBusinessId);
      if (explicit) return explicit;
    }
    if (client.domain) {
      const byDomain = businesses.find(b => b.website_url && b.website_url.includes(client.domain));
      if (byDomain) return byDomain;
    }
    return businesses.find(b => gbpNorm(b.name) === gbpNorm(client.name)) || null;
  }

  async function loadGBPSection(client) {
    const section = document.getElementById('gbp-section');
    section.style.display = 'block';
    gbpClearError();

    let res;
    try {
      res = await fetch('/api/gbp/businesses');
    } catch (e) {
      gbpShowError('network error reaching dashboard proxy: ' + e.message);
      return;
    }

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      gbpShowError(\`list businesses failed (\${res.status}): \${body.slice(0, 300)}\`);
      return;
    }

    let businesses;
    try {
      businesses = await res.json();
    } catch (e) {
      gbpShowError('invalid JSON from gbp-agent: ' + e.message);
      return;
    }

    const match = gbpMatchBusiness(businesses, client);

    if (match) {
      gbpBusinessId = match.id;
      document.getElementById('gbp-not-linked').style.display = 'none';
      document.getElementById('gbp-linked').style.display = 'block';
      document.getElementById('gbp-status-pill').textContent = match.onboarding_status;
      document.getElementById('gbp-status-pill').style.background = match.onboarding_status === 'active' ? '#d4edda' : '#fff3cd';
      document.getElementById('gbp-status-pill').style.color = match.onboarding_status === 'active' ? '#155724' : '#856404';
      document.getElementById('gbp-drive-folder').value = (match.settings || {}).drive_folder_id || '';

      document.getElementById('gbp-business-info').innerHTML = \`
        <div><span style="font-weight:700;color:#888;font-size:10px;letter-spacing:0.06em;text-transform:uppercase;">Business</span><br>\${match.name}</div>
        <div><span style="font-weight:700;color:#888;font-size:10px;letter-spacing:0.06em;text-transform:uppercase;">Location</span><br>\${match.city || '-'}, \${match.state || '-'}</div>
        <div><span style="font-weight:700;color:#888;font-size:10px;letter-spacing:0.06em;text-transform:uppercase;">Website</span><br>\${match.website_url || '-'}</div>
        <div><span style="font-weight:700;color:#888;font-size:10px;letter-spacing:0.06em;text-transform:uppercase;">Phone</span><br>\${match.phone || '-'}</div>
        <div><span style="font-weight:700;color:#888;font-size:10px;letter-spacing:0.06em;text-transform:uppercase;">Category</span><br>\${match.primary_category || '-'}</div>
        <div><span style="font-weight:700;color:#888;font-size:10px;letter-spacing:0.06em;text-transform:uppercase;">ID</span><br><span style="font-size:10px;color:#aaa;">\${match.id}</span></div>
      \`;
      gbpLoadDrafts();
    } else {
      gbpBusinessId = null;
      document.getElementById('gbp-not-linked').style.display = 'block';
      document.getElementById('gbp-linked').style.display = 'none';
      document.getElementById('gbp-status-pill').textContent = 'Not linked';
      document.getElementById('gbp-f-name').value = client.name || '';
      document.getElementById('gbp-f-website').value = client.domain ? 'https://' + client.domain : '';
    }
  }

  function gbpOnboard() {
    document.getElementById('gbp-onboard-form').style.display = 'block';
  }

  async function gbpCreateBusiness() {
    const statusEl = document.getElementById('gbp-create-status');
    statusEl.textContent = 'Creating...';

    const body = {
      name: document.getElementById('gbp-f-name').value,
      website_url: document.getElementById('gbp-f-website').value,
      primary_category: document.getElementById('gbp-f-service').value,
      city: document.getElementById('gbp-f-city').value,
      state: document.getElementById('gbp-f-state').value,
      phone: document.getElementById('gbp-f-phone').value,
    };

    try {
      const res = await fetch('/api/gbp/businesses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const biz = await res.json();
      if (biz.error) { statusEl.textContent = 'Error: ' + biz.error; return; }

      gbpBusinessId = biz.id;

      // Set drive folder if provided
      const driveId = document.getElementById('gbp-f-drive').value;
      if (driveId) {
        await fetch(\`/api/gbp/businesses/\${biz.id}/settings\`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ drive_folder_id: driveId }),
        });
      }

      statusEl.textContent = 'Created! Running research...';

      // Trigger research
      const rRes = await fetch(\`/api/gbp/businesses/\${biz.id}/research\`, { method: 'POST' });
      const rData = await rRes.json();

      if (rData.error) {
        statusEl.textContent = 'Research failed: ' + rData.error;
      } else {
        statusEl.textContent = 'Research complete! Generating content...';
        const cRes = await fetch(\`/api/gbp/businesses/\${biz.id}/generate-content\`, { method: 'POST' });
        const cData = await cRes.json();
        if (cData.error) {
          statusEl.textContent = 'Content gen failed: ' + cData.error;
        } else {
          statusEl.textContent = 'Done! Review drafts below.';
        }
      }

      // Reload the section
      loadGBPSection(current);
    } catch (e) {
      statusEl.textContent = 'Error: ' + e.message;
    }
  }

  function gbpLog(msg) {
    const log = document.getElementById('gbp-action-log');
    log.style.display = 'block';
    log.textContent += msg + '\\n';
    log.scrollTop = log.scrollHeight;
  }

  async function gbpRunResearch() {
    if (!gbpBusinessId) return;
    gbpLog('Starting research...');
    try {
      const res = await fetch(\`/api/gbp/businesses/\${gbpBusinessId}/research\`, { method: 'POST' });
      const data = await res.json();
      gbpLog(data.error ? 'Error: ' + data.error : 'Research complete.');
    } catch (e) { gbpLog('Error: ' + e.message); }
  }

  async function gbpGenerateContent() {
    if (!gbpBusinessId) return;
    gbpLog('Generating content...');
    try {
      const res = await fetch(\`/api/gbp/businesses/\${gbpBusinessId}/generate-content\`, { method: 'POST' });
      const data = await res.json();
      gbpLog(data.error ? 'Error: ' + data.error : \`Generated \${(data.drafts||[]).length} drafts.\`);
      gbpLoadDrafts();
    } catch (e) { gbpLog('Error: ' + e.message); }
  }

  async function gbpGeneratePost() {
    if (!gbpBusinessId) return;
    gbpLog('Generating post...');
    try {
      const res = await fetch(\`/api/gbp/businesses/\${gbpBusinessId}/generate-post\`, { method: 'POST' });
      const data = await res.json();
      gbpLog(data.error ? 'Error: ' + data.error : 'Post generated.');
      gbpLoadDrafts();
    } catch (e) { gbpLog('Error: ' + e.message); }
  }

  async function gbpPublish() {
    if (!gbpBusinessId) return;
    gbpLog('Publishing approved content...');
    try {
      const res = await fetch(\`/api/gbp/businesses/\${gbpBusinessId}/publish\`, { method: 'POST' });
      const data = await res.json();
      if (data.error) { gbpLog('Error: ' + data.error); return; }
      const published = (data.results||[]).filter(r => r.status === 'published').length;
      const failed = (data.results||[]).filter(r => r.status === 'failed').length;
      gbpLog(\`Published: \${published}, Failed: \${failed}\`);
      gbpLoadDrafts();
    } catch (e) { gbpLog('Error: ' + e.message); }
  }

  async function gbpRunAudit() {
    if (!gbpBusinessId) return;
    gbpLog('Running quarterly audit...');
    try {
      const res = await fetch(\`/api/gbp/businesses/\${gbpBusinessId}/audit\`, { method: 'POST' });
      const data = await res.json();
      if (data.error) { gbpLog('Error: ' + data.error); return; }
      gbpLog(data.audit?.changes_recommended
        ? \`Audit complete: \${data.audit.changes.length} change(s) proposed.\`
        : 'Audit complete: no changes recommended.');
      gbpLoadDrafts();
    } catch (e) { gbpLog('Error: ' + e.message); }
  }

  async function gbpSaveDriveFolder() {
    if (!gbpBusinessId) return;
    const folderId = document.getElementById('gbp-drive-folder').value;
    try {
      await fetch(\`/api/gbp/businesses/\${gbpBusinessId}/settings\`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ drive_folder_id: folderId }),
      });
      gbpLog('Drive folder saved.');
    } catch (e) { gbpLog('Error: ' + e.message); }
  }

  async function gbpLoadDrafts() {
    if (!gbpBusinessId) return;
    const filter = document.getElementById('gbp-draft-filter').value;
    const qs = filter ? '?status=' + filter : '';
    try {
      const res = await fetch(\`/api/gbp/businesses/\${gbpBusinessId}/drafts\${qs}\`);
      gbpDrafts = await res.json();
      renderGBPDrafts();
    } catch { gbpDrafts = []; renderGBPDrafts(); }
  }

  function renderGBPDrafts() {
    const list = document.getElementById('gbp-drafts-list');
    const empty = document.getElementById('gbp-drafts-empty');

    if (!gbpDrafts.length) {
      list.innerHTML = '';
      empty.style.display = 'block';
      return;
    }
    empty.style.display = 'none';

    list.innerHTML = gbpDrafts.map(d => \`
      <div class="gbp-draft-row">
        <div class="gbp-draft-type \${d.content_type}">\${d.content_type}</div>
        <div class="gbp-draft-body">
          <div class="gbp-draft-title">\${d.title || 'Untitled'}</div>
          <div class="gbp-draft-content">\${(d.content || '').slice(0, 200)}\${(d.content||'').length > 200 ? '…' : ''}</div>
          <div class="gbp-draft-meta">
            <span class="gbp-draft-status \${d.status}">\${d.status}</span>
            \${d.metadata?.aeo_score ? \`<span style="font-size:10px;color:#888;">AEO: \${d.metadata.aeo_score}</span>\` : ''}
            \${d.metadata?.reason ? \`<span style="font-size:10px;color:#888;" title="\${d.metadata.reason}">Audit change</span>\` : ''}
          </div>
        </div>
        <div class="gbp-draft-actions">
          \${d.status === 'pending' ? \`
            <button class="gbp-approve-btn" onclick="gbpApproveDraft('\${d.id}')">Approve</button>
            <button class="gbp-reject-btn" onclick="gbpRejectDraft('\${d.id}')">Reject</button>
          \` : ''}
        </div>
      </div>
    \`).join('');
  }

  async function gbpApproveDraft(draftId) {
    try {
      await fetch(\`/api/gbp/drafts/\${draftId}/approve\`, { method: 'POST' });
      gbpLoadDrafts();
    } catch (e) { gbpLog('Error: ' + e.message); }
  }

  async function gbpRejectDraft(draftId) {
    const notes = prompt('Revision notes (optional):') || '';
    try {
      await fetch(\`/api/gbp/drafts/\${draftId}/reject\`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision_notes: notes }),
      });
      gbpLoadDrafts();
    } catch (e) { gbpLog('Error: ' + e.message); }
  }

  // ── Boot ───────────────────────────────────────────────────────────────────
  setupTagInput('kw');
  setupTagInput('comp');
  setupTagInput('recip');
  init();
</script>
</body>
</html>`;

// ─── GBP Agent API proxy ─────────────────────────────────────────────────────
const GBP_API = process.env.GBP_AGENT_URL || 'http://localhost:8080';
const GBP_KEY = process.env.GBP_AGENT_API_KEY || '';

if (!process.env.GBP_AGENT_URL) {
  console.warn('[dashboard] GBP_AGENT_URL not set, falling back to http://localhost:8080');
}
if (!GBP_KEY) {
  console.warn('[dashboard] GBP_AGENT_API_KEY not set ; GBP proxy calls will 401');
}

// One forwarder for every proxy route so status codes and bodies always
// pass through. Pre-fix these were scattered try/catch blocks that swallowed
// non-2xx statuses, which is how a silent 401 hid the whole GBP section.
async function gbpProxy(res, path, opts = {}) {
  let upstream;
  try {
    upstream = await fetch(`${GBP_API}${path}`, {
      ...opts,
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': GBP_KEY,
        ...(opts.headers || {}),
      },
    });
  } catch (e) {
    res.status(502).json({ error: `gbp-agent unreachable: ${e.message}` });
    return;
  }

  const body = await upstream.text();
  res.status(upstream.status);
  const ct = upstream.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    res.type('application/json').send(body || '{}');
  } else {
    res.type(ct || 'text/plain').send(body);
  }
}

const jsonBody = (req) => JSON.stringify(req.body || {});

// Businesses
app.get('/api/gbp/businesses', (req, res) => gbpProxy(res, '/api/v1/businesses'));
app.get('/api/gbp/businesses/:id', (req, res) => gbpProxy(res, `/api/v1/businesses/${req.params.id}`));
app.post('/api/gbp/businesses', (req, res) => gbpProxy(res, '/api/v1/businesses', { method: 'POST', body: jsonBody(req) }));
app.patch('/api/gbp/businesses/:id/settings', (req, res) => gbpProxy(res, `/api/v1/businesses/${req.params.id}/settings`, { method: 'PATCH', body: jsonBody(req) }));

// Agent actions
app.post('/api/gbp/businesses/:id/research', (req, res) => gbpProxy(res, `/api/v1/businesses/${req.params.id}/research`, { method: 'POST' }));
app.post('/api/gbp/businesses/:id/generate-content', (req, res) => gbpProxy(res, `/api/v1/businesses/${req.params.id}/generate-content`, { method: 'POST' }));
app.post('/api/gbp/businesses/:id/generate-post', (req, res) => gbpProxy(res, `/api/v1/businesses/${req.params.id}/generate-post`, { method: 'POST' }));
app.post('/api/gbp/businesses/:id/publish', (req, res) => gbpProxy(res, `/api/v1/businesses/${req.params.id}/publish`, { method: 'POST' }));
app.post('/api/gbp/businesses/:id/audit', (req, res) => gbpProxy(res, `/api/v1/businesses/${req.params.id}/audit`, { method: 'POST' }));

// Drafts
app.get('/api/gbp/businesses/:id/drafts', (req, res) => {
  const qs = new URLSearchParams(req.query).toString();
  return gbpProxy(res, `/api/v1/businesses/${req.params.id}/drafts${qs ? '?' + qs : ''}`);
});
app.post('/api/gbp/drafts/:id/approve', (req, res) => gbpProxy(res, `/api/v1/drafts/${req.params.id}/approve`, { method: 'POST' }));
app.post('/api/gbp/drafts/:id/reject', (req, res) => gbpProxy(res, `/api/v1/drafts/${req.params.id}/reject`, { method: 'POST', body: jsonBody(req) }));

// Research
app.get('/api/gbp/businesses/:id/research', (req, res) => gbpProxy(res, `/api/v1/businesses/${req.params.id}/research`));

app.get('/health', (req, res) => {
  res.json({ status: 'ok', uptime: process.uptime() });
});

// Diagnostic: confirms which dashboard process the browser is actually
// talking to and whether the GBP proxy key is loaded in that process.
// Safe to expose: returns a boolean, never the key itself.
app.get('/api/gbp/_debug', (req, res) => {
  res.json({
    pid: process.pid,
    gbp_agent_url: GBP_API,
    gbp_agent_api_key_set: Boolean(GBP_KEY),
    uptime_seconds: Math.round(process.uptime()),
  });
});

// No-cache on the HTML so an updated dashboard process is never masked
// by a browser serving stale inlined JavaScript from disk cache. API
// responses already default to fresh because they're JSON with no ETag
// on the proxy paths.
app.get(/.*/, (req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.send(HTML);
});

const server = app.listen(PORT, () => {
  console.log(`\n  SEO System Dashboard\n`);
  console.log(`  → http://localhost:${PORT}\n`);
  console.log(`  Ctrl+C to stop\n`);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    // Silent exit on port conflict hid a stale process serving outdated
    // code for hours; fail loudly instead so restarts are never deceptive.
    console.error(`\n  ERROR: port ${PORT} is already in use.`);
    console.error(`  Another dashboard (or service) is bound to this port.`);
    console.error(`  Find and stop it:`);
    console.error(`    lsof -iTCP:${PORT} -sTCP:LISTEN`);
    console.error(`    kill <PID>`);
    console.error(`  Or set PORT=<free-port> to bind elsewhere.\n`);
    process.exit(1);
  }
  console.error('Dashboard server error:', err);
  process.exit(1);
});
