# SEO Automation Template

Multi-client, white-label SEO + GEO reporting and execution system. Built around Claude (Anthropic), Google Search Console, Ahrefs API v3, DataForSEO SERP, and Resend. Single-process deployment to Railway with an optional Discord bot, an Express dashboard, and a cron-driven monthly pipeline.

This repo is a sanitized template; fork it, drop in real client configs, and deploy.

## What it does

For each client in `config/clients.js`, every month:

1. Pulls GSC performance, indexing, and core web vitals.
2. Pulls Ahrefs backlinks, keyword gaps, and domain rating; runs DataForSEO live SERP analysis on curated "money keywords" to flag page-architecture gaps.
3. Crawls the site for technical issues (broken links, schema, internal linking, llms.txt, structured answers, EEAT signals).
4. Sends the raw data to Claude for analysis and task generation.
5. Builds a prioritized monthly task list + 4-week content calendar.
6. Renders a white-label PDF report and emails it to the agency for review, then to the client after approval.
7. Executes approved tasks: drafts blog posts, schedules them, publishes via GitHub API, and re-submits new URLs to the Indexing API.
8. Runs a self-audit suite that alerts on data drift, failed pipeline steps, or tasks that miss their target movement.

## Stack

- **Runtime**: Node.js (ES modules), single Railway service with `/app/data` volume.
- **Schedules**: `node-cron` registered at module load (Discord-independent).
- **AI**: Anthropic Claude via `@anthropic-ai/sdk`.
- **Data sources**: Google Search Console (`googleapis`), Ahrefs API v3, DataForSEO SERP, Google Business Profile (OAuth2), Google PageSpeed Insights.
- **Delivery**: Resend (email), Discord (bot + alerts), GitHub Contents API (scheduled blog publishing).
- **UI**: Express dashboard at `:3001` with HTTP Basic Auth.

## Quick start

```bash
git clone https://github.com/<your-org>/seo-automation-template.git
cd seo-automation-template
npm install
cp .env.example .env
# Fill in API keys in .env
mkdir -p keys && cp /path/to/gsc-service-account.json keys/

# Edit config/clients.js: replace the example-client entry with a real client
# (or run the interactive helper)
node scripts/00-add-client.js

# One-off run for a single client
node scripts/run-client.js example-client

# Or run the full multi-client orchestrator
node scripts/orchestrator.js

# Or just start the dashboard
node scripts/dashboard.js
# open http://localhost:3001
```

## Required env vars

See `.env.example`. At minimum:

- `ANTHROPIC_API_KEY`
- `GSC_KEY_JSON` (or `GOOGLE_APPLICATION_CREDENTIALS` pointing at `keys/`)
- `AHREFS_API_KEY`
- `DATAFORSEO_LOGIN` + `DATAFORSEO_PASSWORD`
- `RESEND_API_KEY` + `RESEND_FROM_EMAIL`

Optional:

- `DISCORD_BOT_TOKEN` + `DISCORD_ALERTS_CHANNEL_ID` + `DISCORD_GUILD_ID` (Discord bot)
- `GBP_CLIENT_ID` + `GBP_CLIENT_SECRET` + `GBP_REFRESH_TOKEN` (Google Business Profile)
- `GITHUB_TOKEN` (scheduled blog publishing into a separate Next.js / WP repo)
- `DASHBOARD_PASSWORD` (HTTP Basic Auth on the Express dashboard)

## Deploying to Railway

1. Create a new Railway project, point it at this repo.
2. Add a Volume mounted at `/app/data` (persists task history, raw pulls, and snapshots across deploys).
3. Set the env vars listed above in Railway's project settings.
4. Deploy. Railway will run `node scripts/startup.js` per `railway.toml`.

The dashboard URL Railway assigns is the public surface; everything except `/health` requires `DASHBOARD_PASSWORD`.

## Project structure

```
config/
  clients.js                 # Per-client definitions; the heart of the system
  writing-guide.md           # Brand voice + style guidance fed into AI prompts
scripts/
  00-add-client.js           # Interactive add-client wizard
  01..14-*.js                # Numbered pipeline steps (see CLAUDE.md)
  orchestrator.js            # Runs the full pipeline across all active clients
  dashboard.js               # Express dashboard
  startup.js                 # Railway entry point
lib/                         # Reusable modules (gsc, ahrefs, claude, schema, etc.)
bot/                         # Discord bot (optional)
schedules/                   # Tracked content publishing schedules
templates/                   # Handlebars templates for white-label reports
keys/                        # GSC service-account JSON (gitignored)
data/                        # Per-client raw pulls and report history (gitignored)
```

## Conventions

- New clients are isolated by `id`: `data/<id>/<YYYY-MM>/` for raw data, `assets/<id>/` for branding (logo).
- All AI prompts reference `client.businessDescription`, `client.targetKeywords`, and `client.competitors`. Quality of these directly drives quality of analysis.
- `data/` is never committed; it only exists on the Railway volume or on a developer laptop.
- `schedules/` IS committed so scheduled posts survive a redeploy.

## License

MIT. Use it, fork it, build a competitor; the system isn't the moat, the operator is.
