# Claude Instructions

This is a **Node.js backend project** designed to deploy to Railway as a single persistent service. It has no frontend UI to preview locally.

## Architecture

- One process (`scripts/startup.js`) starts `bot/index.js`, which dynamically imports `scripts/dashboard.js` (Express UI) so they share the same Railway volume mounted at `/app/data`. Railway volumes cannot be shared across services, so everything lives in this single process.
- The Discord bot is **optional**: if `DISCORD_BOT_TOKEN` is absent, `bot/index.js` skips `client.login()` and logs a warning. The dashboard and `node-cron` schedules still run normally.
- Cron schedules are registered at module load, not inside `client.once('ready', ...)`, so they fire even when Discord is disabled.
- The dashboard listens on `process.env.PORT || 3001` and exposes `/health` as an unauthenticated status probe; everything else is behind HTTP Basic Auth when `DASHBOARD_PASSWORD` is set.
- The dashboard can be run standalone locally via `node scripts/dashboard.js`.

## Working on this codebase

- Do NOT use preview_* tools or require a running dev server to verify changes; this is a backend service.
- Do NOT start a preview server before or after editing files.
- Verify code changes by reading source files directly.
- Pipeline scripts in `scripts/` can be run individually or chained via `scripts/orchestrator.js`.
- The bot handles scheduling internally: daily GSC check at 7am UTC, weekly Ahrefs on Mondays at 7:30am UTC, monthly pipeline on the 1st at 8am UTC.
- The `data/` directory is in `.gitignore`; anything there only exists on the deployed Railway volume or on your laptop.
- `schedules/` IS tracked: content publishing schedules live there.
- `keys/` is in `.gitignore`: drop GSC service-account JSON files here for local dev. On Railway, paste the JSON into env var `GSC_KEY_JSON` instead.

## Adding a client

Two paths:

1. Edit `config/clients.js` directly and add an entry next to `example-client`.
2. Run `node scripts/00-add-client.js` for an interactive prompt (writes to the same file).

A new client requires:

- A unique `id` slug (used for `data/<id>/` and `assets/<id>/` folder names).
- GSC property + service-account access.
- Ahrefs domain + competitor list.
- DataForSEO credentials (shared across clients via env vars).
- Anthropic API key (shared).

## Pipeline scripts

Numbered scripts in `scripts/` are designed to run in order. Each writes its output to `data/<client>/<YYYY-MM>/`:

- `01-pull-gsc.js`: Search Console performance + indexing
- `02-pull-ahrefs.js`: backlinks, keyword gaps, domain rating
- `02c-money-keyword-serp.js`: live top-10 SERP analysis for high-intent queries
- `03-crawl-technical.js`: site crawl, broken links, technical issues
- `03b-fetch-content.js`: content inventory
- `04-analyze.js`: Claude synthesizes findings
- `05-build-tasks.js`: turns analysis into a task list and content calendar
- `06-retrospective.js`: compares last month's tasks against actual movement
- `07-generate-report.js`: white-label PDF
- `08-review-email.js`: emails report to the agency for approval
- `09-deliver-report.js`: sends to client after approval
- `10-implement.js`: agent execution of approved tasks
- `10b-publish-scheduled.js`: publishes scheduled blog posts via GitHub API
- `11-index.js`: submits new URLs via Indexing API
- `12-update-writing-guide.js`: feeds learnings back into the per-client writing guide
- `14-audit-system.js`: self-audit, alerts on failures
