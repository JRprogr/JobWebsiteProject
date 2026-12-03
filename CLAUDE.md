# Project Brief: Space/Defense Job Board

## What this is
A portfolio project: a job board aggregating open roles from space/defense
company career pages (Anduril, SpaceX, Palantir, RTX, Lockheed, Northrop,
etc.), inspired by jobyap.com but scoped to this one industry.
Non-commercial. Solo build, ~2 weeks.

## Explicit non-goals (do not build these)
- No user accounts, auth, or login
- No comments/discussion threads on postings
- No employer-facing tools (posting jobs, dashboards, applicant tracking)
- No real-time websocket "live" feed — "live" means the feed reflects the
  most recent cron scrape, not push updates
- No attempt to scrape ATS platforms that require auth or aggressively
  block bots — skip and log, don't fight it

## Stack
- Next.js (App Router, TypeScript) — SSR/ISR for indexable job + company pages
- Tailwind — styling
- Postgres via Neon — serverless, scale-to-zero, no realtime/auth needed
- Vercel — hosting only (Hobby, no scraping: its fair-use rules forbid it); GitHub Actions cron runs the scraper
- Claude Code — primary build driver reading this file

## Data model (get this right before writing any adapter)

```sql
companies (
  id            uuid primary key default gen_random_uuid(),
  name          text not null,
  slug          text unique not null,
  logo_url      text,
  classification text,       -- one of the 10 keys in lib/classifications.ts (the column was called sector until migration 006): prime, defence, launch, propulsion, satellites, components, earth-observation, space-ops, services, institutions
  source_type   text not null, -- 'greenhouse' | 'lever' | 'workday' | 'custom'
  source_config jsonb not null, -- board token, tenant id, base url, whatever the adapter needs
  active        boolean default true,
  created_at    timestamptz default now()
);

jobs (
  id                 uuid primary key default gen_random_uuid(),
  company_id         uuid references companies(id),
  external_id        text not null,   -- the ID from the source ATS, stable across runs
  title              text not null,
  location_raw       text,
  location_country   text,
  location_city      text,
  remote             boolean default false,
  department         text,
  url                text not null,
  salary_min         int,
  salary_max         int,
  salary_currency    text,
  posted_at          timestamptz,     -- from source if available, else first_seen_at
  first_seen_at      timestamptz not null default now(),
  last_seen_at       timestamptz not null default now(),
  removed_at         timestamptz,     -- null = active; set when a scrape run doesn't see it
  source_type        text not null,
  tags               text[] default '{}',
  unique (company_id, external_id)
);

scrape_runs (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid references companies(id),
  started_at    timestamptz not null default now(),
  finished_at   timestamptz,
  status        text,           -- 'success' | 'partial' | 'failed'
  jobs_found    int,
  jobs_added    int,
  jobs_removed  int,
  error         text
);
```

**Diffing logic (this is the core of "statistics" — build it into every
adapter from day one, not later):**
On each scrape run for a company:
1. Fetch current postings from source.
2. Upsert each by `(company_id, external_id)`: update `last_seen_at`, and
   other fields if changed; insert if new (sets `first_seen_at`).
3. Any job for that company with `removed_at is null` AND not present in
   this run's result set → set `removed_at = now()`.
4. Write one `scrape_runs` row summarizing found/added/removed counts.

This is what makes the stats page (added/removed/net, leaderboards, charts)
just a query over `jobs` + `scrape_runs` later — no separate event log needed.

## Scraper adapter contract
Every adapter is a function with this shape, regardless of source:

```ts
type NormalizedJob = {
  external_id: string;
  title: string;
  location_raw: string | null;
  remote: boolean;
  department: string | null;
  url: string;
  salary_min: number | null;
  salary_max: number | null;
  salary_currency: string | null;
  posted_at: string | null; // ISO
  country_hint?: string | null; // ISO-2 when the source provides one (e.g. Lever)
  description?: string | null; // plain text, only for jobs not processed before; used for experience extraction and stored in job_details
};

type AdapterContext = {
  known: Map<string, string>; // external_id -> title of jobs whose details were already processed
  backfill: boolean; // CLI backfill may fetch many more detail pages than a cron run
};

type Adapter = (company: Company, ctx: AdapterContext) => Promise<NormalizedJob[]>;

// Per-source fetch of one listing's plain text; only the scraper uses it (lib/texts.ts fills in texts a scrape run did not provide)
type DetailFetcher = (company: Company, job: { external_id: string; url: string }) => Promise<string | null>;
```

Adapters normalize into this shape; the diffing/upsert logic above is
source-agnostic and lives outside the adapters.

Build order for adapters: Greenhouse first (public JSON API,
`boards-api.greenhouse.io/v1/boards/{token}/jobs`), then Lever
(`api.lever.co/v0/postings/{site}`), then Workday last (client-rendered,
per-tenant paths — budget 2-3 days, treat as best-effort coverage, not
exhaustive).

## Coding conventions
- TypeScript strict mode, no `any` unless justified with a comment
- Server components by default; client components only where interactivity
  is required (filters, sort controls)
- All DB access through a single `lib/db.ts` — no scattered client instances
- Adapters live in `lib/adapters/{source}.ts`, one file per source type
- Env vars for anything secret or environment-specific; never hardcode
  company-specific tokens outside `source_config`

## Build order reference
1. Repo + Neon + CLAUDE.md (this file)
2. Claude Design pass for UI direction
3. App scaffold + schema migration
4. Greenhouse + Lever adapters, diffing logic, seed 15-20 companies
5. Cron wiring, first real scrape
6. Frontend wired to live data (feed, filters, stats)
7. Workday adapter for 2-3 priority companies
8. Coffee button (Stripe Payment Link, no custom payment flow)
9. Polish + deploy

## Schema additions since the original design
- `jobs.location_region` and `jobs.location_countries text[]` (all countries a posting lists; `location_country` stays the primary).
- `jobs.experience_min/max/kind` ('explicit' | 'estimated') extracted from listing text during scraping; `jobs.details_checked_at` marks jobs whose text was processed.
- `job_details(job_id, body, fetched_at)`: the listing text of every open job, capped at 20k chars (about 4 KB on average). Since batch 3 it is filled by the scraper (see "Data lifecycle"), never by the web app. An empty body means "the source has no text for this job". After a change to `lib/experience.ts` (its cases live in `scripts/check-experience.mts`), `npm run scrape -- --reextract [slugs]` recomputes experience from the stored texts without contacting any employer (workflow dispatch option "reextract"); re-reading sources (`--backfill`) is only needed for texts that were never stored.
- `companies.careers_url` and `companies.hq_country`: shown on the Company Register page.

## Workday adapter (`lib/adapters/workday.ts`)
Pilot company: Airbus Defence and Space (`airbus-defence-and-space`). Airbus runs one Workday tenant (`ag`/`wd3`/site
`Airbus`) for its whole group, so `source_config.hiring_company_ids` holds the Workday `hiringCompany` facet ids for
just the Defence and Space legal entities (found via the tenant's own `/wday/cxs/{tenant}/{site}/jobs` facets) —
without it the adapter would pull in Airbus Commercial, Helicopters, etc. too. Workday's CXS API (what its own
careers UI calls) caps `limit` at 20 per page, so listing paginates; unlike Greenhouse/Lever/custom, both the
country and the city-level location only come back from the **per-job detail fetch**, not the cheap list endpoint —
budget a `--backfill` run after adding a new Workday company so location data isn't mostly empty until it trickles
in at 30 jobs/run. A posting's stable id is `bulletFields[0]`, not the tail of `externalPath` — Workday appends a
`-1`/`-2` disambiguator to the path (not the id) when two postings share a title and location.

Because location can be detail-gated like this, `lib/scrape.ts`'s upsert preserves the last-resolved
`location_country`/`location_countries`/`location_city` when a run doesn't produce a fresh value (mirrors how
`experience_min/max/kind` already only update when a run actually re-reads the description) — a company whose
adapter only returns real location on the runs it happens to detail a job must not have that job's location blanked
out on every other run.

Scoping options in `source_config` (all optional, tried in this order of preference):
- `hiring_company_ids`: Workday `hiringCompany` facet ids — when the tenant has that facet (Airbus, Leonardo).
- `search_text` + `bullet_match_regex`: for a shared tenant with no company facet (Thales): the CXS keyword search narrows the list, then any `bulletFields` entry must match the regex (Thales puts the legal entity there, e.g. "Thales Alenia Space France Sas").
- `exclude_locations_regex`: for a tenant with thousands of postings (RTX, ~4,800): the adapter reads the tenant's own `locations` facet on the first request and applies every location id whose descriptor does NOT match the regex, so paging never touches the excluded postings. RTX excludes non-European site prefixes, which keeps it at ~320 roles.
- `default_country`: resolves bare US state codes ("Huntsville, AL") for US-based tenants (Blue Origin, Vantor).
- `hiring_company_regex` / `exclude_hiring_company_regex`: pick the legal entities of a shared tenant by the descriptors of its own `hiringCompany` facet (read from the first response, like `exclude_locations_regex`). Leonardo's tenant also carries Telespazio, Telespazio Germany GmbH, Telespazio Brasile, Telespazio Belgio, Telespazio Iberica: the company `telespazio` takes `^Telespazio` (about 56 roles, logo = Leonardo's by the user's wish, `LOCAL.telespazio`), `leonardo` excludes it, and an entity that appears later lands on the right side without a config change. E-Geos stays with Leonardo. The first production run moves those roles, so Statistics shows a one-off +56 added for Telespazio and -56 removed for Leonardo.

The requisition id is the first `bulletFields` entry that looks like an id (`^[A-Za-z]{0,4}-?\d{4,}$`), else the tail of `externalPath`; some tenants (Thales, RTX) put other fields first.

## Classification taxonomy
`lib/classifications.ts` is the single source for the 10 classification keys (formerly "sectors"), their display labels and their display order. The URL parameter is `?classification=` (overview and register), the seed key is `classification`. Every UI spot goes through `classificationLabel()`/`sortClassifications()` — never `.toUpperCase()` a raw key.

## Company logos
`companies.logo_url` points at `public/logos/<slug>.png` (128x128, transparent). `npm run logos [slug ...]` downloads them (site apple-touch/svg icon first, gstatic favicon as fallback), using the domain in `db/seed/websites.json`, then writes `logo_url` into `db/seed/companies.json`; run `npm run db:seed` afterwards. Add every new company's domain to `websites.json`. `CompanyLogo` renders them on a white disc in both themes and falls back to the initial letter.
Logos supplied by hand (screenshots, brand-centre downloads) are listed in the `LOCAL` table of `scripts/fetch-logos.mts` with their source image in `db/seed/logo-sources/<slug>.png`: `key` makes a solid screenshot background transparent, `bg` gives white-on-black marks their own tile, `crop` takes an emblem out of a wide logo. Re-running `npm run logos <slug>` rebuilds them from those sources.

## ATS adapters added in Phase 2 (`lib/adapters/{personio,teamtailor,recruitee,bamboohr,ashby}.ts`)
All read the platform's public feed; helpers live in `lib/adapters/http.ts` (fetch with UA and timeout, `isEvergreen`) and `lib/xml.ts` (tiny tolerant XML reader).
- **personio**: `source_config {subdomain, tld ("de"|"com"), default_country}` → `https://<subdomain>.jobs.personio.<tld>/xml` (full descriptions inline). Falls back to `/search.json` when the XML feed 404s (Polaris). Some accounts leave `<jobDescriptions>` empty in the feed (Okapi Orbits); new jobs without text then get it from the job page's JobPosting JSON-LD (30 per run, 300 with `--backfill`).
- **teamtailor**: `{host, default_country}` → `https://<host>/jobs.rss` (works on custom domains too). Job id = the number in the `/jobs/<id>-slug` URL.
- **recruitee**: `{host, default_country}` → `https://<host>/api/offers/` (custom domains work).
- **bamboohr**: `{subdomain}` → `/careers/list` has city/state but **no country or text**; the per-job `/careers/<id>/detail` gives both, so it follows the Workday pattern (30 details per cron run, `--backfill` does all; the upsert preserves an already-resolved country).
- **ashby**: `{board, default_country}` → `https://api.ashbyhq.com/posting-api/job-board/<board>`; structured address country is used.
- `default_country` is only a fallback `country_hint` when a listing's location names no country the parser knows (it never overrides a parsed country). Evergreen entries ("Initiativbewerbung", "Unsolicited application", "Open applications", "Talent pool"…) are skipped by every one of these adapters via `isEvergreen`.
- New company checklist: seed entry in `db/seed/companies.json` (+ `db/seed/websites.json` domain), `npm run db:seed`, `npm run scrape <slug> -- --backfill`, `npm run logos <slug>`.

## ATS adapters added in Phase 3
- **successfactors** (`{base, prefix?, default_country?}`: ESA, SES, Beyond Gravity): server-rendered `<base><prefix>/search/?q=&startrow=N`, two layouts (table rows / tiles) parsed by `parseSearchPage`; pages until no new ids; per-job page text via `parseDlrPage` (30 detail fetches per cron run, `--backfill` all, like Workday). Locations arrive as "City, CC[, zip]" — `isoPlace()` splits the ISO code off as `country_hint`, because the location parser would read IN/DE/AL/… as US states.
- **custom kind `gkn-api`** (GKN Aerospace): `POST joinus.gknaerospace.com/api/jobs` pages of 50 with full descriptions; same ISO-code-as-hint handling.
- **factorial** (`{host, default_country}`): the start page lists all jobs (data attributes + location filter options); job page gives text and a "City, Country" chip.
- **hibob** (`{subdomain}`): `GET <sub>.careers.hibob.com/api/job-ad` with header `companyIdentifier: <sub>`; descriptions inline.
- **skeeled** (`{board_id}` or `{listing_url}`, plus `default_country`): board page cards, or (LIST) the employer's own page whose cards link to `app.skeeled.com/offer/c/<id>`; text from the offer page's `offer-description` block.
- **odoo** (`{host, default_country}`): `/jobs` cards (paged via `/jobs/page/N`), text from `itemprop="description"`. EnduroSat is NOT an Odoo jobs site (static page; Phase 5).
- `scripts/fetch-logos.mts` has an `OVERRIDES` map for logos that need a specific file/background (Novaspace, AST, Swissto12).

## ATS adapters added in Phase 4
- **eightfold** (Lockheed Martin; `{base, domain, locations[]}`): `/api/pcsx/search` (10 per page) queried once per country name in `locations`, deduped, then kept only if a position's location carries a European ISO-3 code; text from `/api/pcsx/position_details`. Country names are spelled out in `location_raw` (the parser reads "DE"/"IN" as US states).
- **cornerstone** (OHB, GMV; `{host, corp, site?}`): the careers page embeds a bearer token, which the site's own `rec-job-search/external/jobs` service accepts (100 per page, description inline). `stripCss()` removes a vendor stylesheet that GMV's descriptions come polluted with. The search only returns the tasks part of a listing, so new listings get their complete advertisement from the career site's own `Services/API/ATS/CareerSite/<site>/JobRequisitions/<id>` (same token; 30 per cron run, 400 with `--backfill`, like the other detail-gated adapters). OHB's template requisitions ("insert title of the position") are skipped.
- **workable** (SatVu; `{account}`), **ultipro** (MDA Space; `{board}` = the full `…/JobBoard/<guid>` URL, which is already the Europe/Middle East board), **jibe** (Viasat; `{base}` → `/api/jobs?page=N&limit=100`), **talentbrew** (Boeing; `{base, keywords, organization_ids, default_country}` → JSON-wrapped HTML results, text from each page's JobPosting JSON-LD), **talentsoft** (Dassault Aviation; `{base, default_country}`: RSS feeds are capped at 20 offers, so all offers are the union over the family/contract/region/country/education feeds listed on `tous-les-flux-rss.aspx`; verified equal to the site's own total).
- **custom kind `kongsberg-web`**: kongsberg.com's own filtered vacancies page + vacancy pages (their Easycruit ATS sits behind a bot check).
- **clinch** (Redwire): written, but careers.rdw.com now answers with an AWS WAF challenge (HTTP 202, empty body), so the company is `active: false`. Per the project rule, don't fight bot walls.
- Skipped on purpose: Rheinmetall (1,406 roles behind 141 heavy JS pages, ~50 MB per refresh, no feed — not compatible with the 60 s cron), Intuitive Machines (ADP, US-only, low value), EnduroSat (static page with no job list).

## Phase 5 adapters (small boards)
Small career pages share `lib/adapters/board.ts` (`runBoard`): an adapter turns its page into `Row`s (id, url, title, location, department, optional inline `text`), and the runner does the usual detail-gated text fetch (30 new listings per cron run, more with `--backfill`).
- **peopleforce** (Scanway; `{subdomain, default_country}`): `<sub>.peopleforce.io/careers?page=N` cards (no location on the list), text from the `fr-view` block.
- **hron** (GomSpace; `{subdomain, default_country, place_countries?}`): the HR-ON start page lists every position with its place of work; `place_countries` maps a place outside the default country to its ISO code (`"Esch-sur-Alzette": "LU"`).
- **intervieweb** (Avio; `{base, default_country}`): first page from `<base>/en/career`, later pages via the CSRF-tokened POST URL embedded in it; per-listing JobPosting JSON-LD.
- **clarityloop** (AAC Clyde Space; `{list_url, default_country}`): `list_url` is the embedded `hr.clarityloop.com/.../open-recruitments/<token>/` page; text from the application-form page (`recruitmentInfoBody`).
- **custom kind `link-list`** (`lib/adapters/linklist.ts`, one config-driven adapter for small career pages without an ATS; ~30 companies: KP Labs, Liftero, Latitude, Esyen, Andøya, Almatech, Amphinicy, Creotech, Maana, PIAP, SAB, SAGA, ESPI, Space Dreams, Space Norway, Unseenlabs, PLD Space, Admatis, Officina Stellare, Blackswan, Neuraspace, GTD). Three shapes chosen by which key is set: `link_regex` (one page per job; group 1 = link; title from `title_regex`, `title_tag: true` or the first h1), `item_regex` (everything on one page; named groups `title`, optional `location` or `city`+`country`, `url`; the text is the HTML up to the next match or `item_end`; `fetch_text: true` reads the text from each url instead), `json_regex` + `json_map` (+ `json_path`; JSON embedded in the page, e.g. PLD Space's Vue prop). Common: `list_url` (+ `page_template` with `{n}`, `max_pages`), `body_marker`, `id_regex`, `location_regex`, `location_strip`, `title_skip`, `default_country`. Link-mode jobs already processed are not fetched again. To add a page: try the config in a scratch script that calls `linkList` with `{slug, source_config}` and prints the rows, then seed it.
- **custom kind `eu-portal`** (EUSPA; `{base, default_country}`): the Kendo grid endpoint `POST /Home/Index_Binding?showOnly=current`, only rows open for applications.
- **custom kind `wix-board`** (Infinite Orbits; `{list_url, default_country}`): Wix repeater cards; text between "Apply Now" and the footer.
- Tried in Phase 5 and NOT scrapable (now listed in the register only, see the last section; EnduroSat and Intuitive Machines were built afterwards): Gate Space and Gradel (Cloudflare/403 for Node's TLS fingerprint, bot wall), Rheinmetall (too heavy), OQ Technology, Odysseus Space, adwaisEO and LookUp Space (script-rendered; ECAPS was removed altogether, it looks decommissioned), Anywaves, Bradford, Antwerp Space, Skyrora, Needronix, OroraTech, GovSat and Sirius (no open roles or no list). Still neither scraped nor listed: Aldoria (only an email address), NanoAvionics (times out) and SpaceOpal (expired TLS certificate).
- The experience extractor (`lib/experience.ts`) also reads Polish and Italian ("lat/lata doświadczenia", "anni di esperienza", "staż", "tirocinio"); older rows only pick that up on a `--backfill`.

## Register-only companies, hand-added later (bug log 7)
- Companies with `source_type: "none"` and `active: false` are shown in the Company Register with a "[ SCRAPE NOT AVAILABLE ]" badge and dashes instead of figures (no VIEW ROLES button), but are not scraped, counted in the headline/footer, or offered as a filter. `active: false` alone (Redwire) is treated the same way. Fifteen were added this way (ECAPS was dropped later); seed entries carry `source_config: {}`.
- **oraclecloud** (Honeywell Aerospace; `{host, site, site_number, default_country}`): Oracle Recruiting Cloud's own REST service (`hcmRestApi/resources/latest/recruitingCEJobRequisitions`, 100 per page, plus `recruitingCEJobRequisitionDetails` per listing). Detail-gated like Workday (30 per cron run, 300 with `--backfill`).
- **adp** (Intuitive Machines; `{cid, cc_id, default_country}`): ADP Workforce Now's public `job-requisitions` service, 20 per page via `$top/$skip`, description from the per-requisition call.
- **custom kind `safran-web`** (Safran, scoped to the space and defence entities through `companies` filter ids; the group has ~4,000 offers, mostly civil): only list pages are readable, every offer page answers with a Cloudflare challenge, so there is no listing text (experience comes from the title; the details API answers "No listing text available"). A failing list page fails the whole run so a partial list never marks offers as removed. **Switched off 2026-12-03** (`active: false`, config kept): safran-group.com now answers Cloudflare 403 "Sorry, you have been blocked" to the bot, from GitHub and from a home PC alike; housekeeping closes its open jobs. Switch it on again only if a plain request gets through.
- `link-list` gained: `jsonld: true` (CSEM: the whole posting from the page's JobPosting JSON-LD), named group `description` (EnduroSat keeps each listing in an entity-encoded HTML attribute), named group `id`, `place_countries` (place -> ISO code for places the location parser doesn't know: SAGA's Hanoi, EnduroSat's Naples), and PDF listings (`lib/pdf.ts`, `unpdf`; Neuraspace and Blackswan publish their descriptions as PDFs, `fetch_text: true`).
- The location parser (`lib/location.ts`) also knows Morocco, Tunisia, Puerto Rico and a few other non-European countries; `decodeEntities` knows the accented Latin entities.
- Footer stamp: the panel in the footer shows the id `JWEU0001-V8`, the last successful scrape (UTC) and the number of live employers (`footerStamp()`); static pages have `revalidate = 600` so it refreshes.

## Deployment (Batch 1 of the pre-deploy plan)
- `npm run build` = `node scripts/predeploy.mts && next build`. `scripts/predeploy.mts` runs `migrate.mts` and `seed.mts` only when `VERCEL_ENV === "production"`, so a push to main ships code and database together and a failing migration stops the deploy; preview and local builds never touch a database. Consequence: `db/seed/companies.json` is the source of truth for the company list in production too (the seed does not delete companies, remove those by hand).
- `vercel.json` pins the function region to `fra1` (next to Neon in Frankfurt) and has no crons: scraping must not run on Vercel (its fair-use page lists scrapers under "Never fair use"), it runs on GitHub Actions (see "Scraper runtime"). `package.json` `engines.node` is `24.x` (the scripts rely on Node's built-in TypeScript stripping).
- `SITE_URL` (`lib/site.ts`): `NEXT_PUBLIC_SITE_URL`, else `https://$VERCEL_PROJECT_PRODUCTION_URL`, else localhost. The address itself is not written down anywhere in the repository; change it with the environment variable (Vercel) and the `SITE_URL` Actions variable (GitHub).
- Environment: `DATABASE_URL` (Vercel Production + GitHub secret = the production Neon branch; local `.env.local` points at the Neon `dev` branch), `OPERATOR_NAME` and `OPERATOR_ADDRESS` (Impressum; address lines separated by `|`), `NEXT_PUBLIC_SITE_URL` (optional). `.env.example` documents them; every other `.env*` file is gitignored.
- The operator's name and address are deliberately NOT in the repository: `lib/site.ts` reads them from the environment (placeholder text when unset), `scripts/predeploy.mts` fails a production build without them, and they were scrubbed from the git history before the repo went public. Never write them into a file, a commit message or a memory note.
- Commits use the GitHub noreply address (repo-local git config), never a personal mailbox.

## Scraper runtime (Batch 2 of the pre-deploy plan)
- Scraping runs in `.github/workflows/scrape.yml` (cron `17 */3 * * *`, every three hours since the Neon free quota ran out in October 2026, plus manual dispatch with optional `slugs` and `backfill` inputs; `concurrency` group so runs never overlap; 30 minute timeout; Node 24, `npm ci --omit=dev`). It runs `node scripts/scrape.mts --due`. Secret `DATABASE_URL` = production Neon branch (repo Settings > Secrets and variables > Actions), repository variable `SITE_URL` = the public address (goes into the bot's user agent). The old `/api/cron/scrape` route, `CRON_SECRET` and the Vercel cron are gone.
- `scripts/scrape.mts`: no argument = every active company sequentially; slugs = just those; `--due` = `scrapeDue()` (four at a time plus the Workday lane, 25 minute budget, prints one line per company and GitHub `::warning` annotations for failed/held-back ones); `--backfill` reads many more listing texts; `--force` skips the result guard. The run exits 1 only when at least five companies were scraped and more than half failed (blocked IP, network), one broken source never fails it.
- **Cadence tiers**: `scrapeDue()` treats a company as due when its last run is older than `source_config.every_hours` (default 3 via `DEFAULT_EVERY_HOURS` in `lib/scrape.ts`, minus 10 minutes of slack so cron drift never skips a cycle). Big boards that are not on Workday have `every_hours: 6` in the seed (honeywell, boeing-space, lockheed-martin, safran, northrop-grumman, aws, l3harris), every Workday company has `every_hours: 20` (about once a day, also when GitHub only fires the schedule once a day). After a failed, held-back or interrupted run a company is retried after 50 minutes, except Workday companies, which wait their full interval. New companies are due immediately. The key is scheduling only, adapters ignore it.
- **Result guard** (`scrapeCompany` in `lib/scrape.ts`): if a run would remove more than 30% of a company's active jobs (only when it has at least 10), or all of them, the found jobs are still upserted but nothing is marked removed; the run is stored as status `partial` with the reason in `error`. The next run applies the removals only if the previous finished run was `partial` and found about the same number of jobs (within max(2, 5%)); an EMPTY result needs a day of consecutive held-back runs instead (an empty page is usually a blocked source, and a false wipe hides jobs). A source that recovers simply carries on. `--force` bypasses it (use after a deliberate adapter rewrite that legitimately finds far fewer jobs). Statistics and the footer only count `success` runs.
- `politeFetch()` (`lib/adapters/http.ts`) is the only way adapters fetch: it sets the user agent unless one is given and retries HTTP 429/502/503/504 (Retry-After honoured, capped at 20 s, three attempts) and dropped connections. A response marked `cf-mitigated: challenge` (Cloudflare's "prove you are a browser" page) is a refusal and is never retried. Never call `fetch` directly in an adapter.
- **User agent**: `Mozilla/5.0 (compatible; DSCareersBot/0.1; +<SITE_URL>/faq; <CONTACT_EMAIL>)` (only the mailbox when `SITE_URL` is localhost). The Q&A page has an entry "Which bot visits employer pages, and how can an employer opt out?" (runs from GitHub's servers, at most hourly, public pages only, opt-out by email). Employers' robots.txt is not evaluated.
- **Incomplete certificate chains**: some sites send only their own certificate (pldspace.com misses the Sectigo intermediate). Browsers and Windows fetch the missing intermediate themselves, Node on a GitHub runner does not (`UNABLE_TO_VERIFY_LEAF_SIGNATURE`). The workflow therefore sets `NODE_EXTRA_CA_CERTS` to `certs/intermediates.pem`; add further intermediates there (download from the leaf certificate's "CA Issuers" URL, convert to PEM). The developer's PC has `NODE_USE_SYSTEM_CA=1`, which hides this problem: to test the way the runner sees a site run node with `NODE_USE_SYSTEM_CA=0 NODE_EXTRA_CA_CERTS=certs/intermediates.pem`.
- **First real run on GitHub (2026-09-25)**: whole pass 76 s, 104 of 108 companies fine. Blocked from GitHub's datacenter IPs but fine from a home IP: space-norway (finn.no answers 403), pld-space and esyen (`fetch failed`, cause was not logged yet), officina-stellare (empty page, held back by the guard). `politeFetch` now puts the cause (ECONNRESET, timeout…) into the error text, so the next annotation says why. Options if it stays blocked: leave as is (warnings only), run those slugs from a PC with residential IP, or move them to register-only.
- **Workday behind a Cloudflare challenge (since 2026-11-15)**: the CXS API of the Workday tenants started answering the bot with HTTP 429 and `cf-mitigated: challenge`, from GitHub and from a home PC, intermittently (Airbus got through once in between). A failed run removes nothing, so affected listings stay open but go stale. The scraper does NOT disguise itself as a browser. What it does instead (2026-12-03): `scrapeMany` runs Workday companies in one lane, one at a time with 30 s pauses; `lib/adapters/workday.ts` and the text top-up ask for one page at a time, `WORKDAY_GAP_MS` apart; once a source refuses, details and top-up stop (`BotChallengeError`). Check the run annotations after about a week; if tenants stay blocked, the open choice is register-only (`active: false`) versus showing a "last refreshed" date.
- The details endpoint `/api/jobs/[id]/details` only reads `job_details` (see "Data lifecycle"); nothing is fetched from an employer while someone browses the site.

## Data lifecycle (Batch 3 of the pre-deploy plan)
- **Listing text is stored at scrape time.** `scrapeCompany` writes every `description` an adapter returns into `job_details` (empty text = marker "processed, no text", never overwrites real text). `lib/texts.ts` `fillTexts()` then tops up: open jobs without a `job_details` row get their text from the source's `DetailFetcher`, 20 per company and run (`TOP_UP` in `lib/scrape.ts`), an empty body is stored when the fetcher answers "no text" so it isn't asked again, a fetch that throws is retried on a later run. `npm run scrape -- --texts [slugs]` (workflow dispatch with the "backfill" option) does the same for every missing text at once, the one-off catch-up (about 14k jobs, SpaceX alone 2,600 requests).
- `lib/details.ts` `getJobDetails` is a plain database read (the web bundle imports no adapter). Never add a fetch to an employer back into the web app: Vercel's fair-use rules list scrapers under "Never fair use".
- `source_config.store_text: false` keeps a company's listing text out of the database (nothing stored, existing text deleted by housekeeping). Use it if an employer asks for that or its terms forbid copying its listings; `storesText()` in `lib/texts.ts`.
- **Housekeeping** (`lib/housekeeping.ts`, runs at the end of every `--due` run and of a full `--texts` run, must never fail the run): scrape history older than 60 days is deleted except each company's first successful run (the Statistics baseline); open jobs of switched-off (`active = false`) companies are closed with `removed_at = last_seen_at` (this cleaned up Redwire's stale jobs); listing texts of jobs closed more than 30 days ago are deleted (a job that comes back is refilled by the top-up).
- **Backups**: `.github/workflows/backup.yml` dumps the production database every Sunday (`pg_dump` 18 in the `postgres:18` image, custom format, listing texts excluded because `scrape` refills them) and keeps it as a workflow artifact for 30 days (artifacts of a public repo are downloadable by signed-in GitHub users; the data is the same as on the site). Secret `BACKUP_DATABASE_URL` (a read-only role) is optional, the workflow falls back to `DATABASE_URL`. Restore steps are in the README.

## Reliability (Batch 4 of the pre-deploy plan)
- `app/error.tsx` (route-level boundary, brings `TopBar` only because the footer is an async server component that asks the database) and `app/global-error.tsx` (replaces the whole document, own inline stylesheet, follows the OS colour scheme). In Next 16.3 the props are `error` and `retry` (`unstable_retry` before 16.3, `reset` only clears state). A failing server render answers 500 with a shell, the boundary paints in the browser, so `curl` alone does not show the error page.
- `/api/health` (`app/api/health/route.ts`): 200 `ok` when the database answers and the last successful scrape finished within `STALE_MINUTES` (1800, i.e. 30 hours — see the note below), otherwise 503 `stale` or `down` (never cached; the healthy answer is cached 30 s). `.github/workflows/monitor.yml` (hourly at :47, variable `SITE_URL`, follows redirects) fails after three tries and skips a site answering `x-vercel-error: DEPLOYMENT_PAUSED`. `robots.txt` disallows `/api/`.
- **GitHub's scheduled-workflow trigger is unreliable in practice, not just in theory** (measured 2026-09-30 from the Actions run history of both `scrape.yml` and `monitor.yml`): despite an hourly cron, the gap between two runs has ranged from a few minutes up to about 8.5 hours, on nearly every run since the schedule went live, not as an occasional blip. From 2026-12-01 it fired the scrape only about once a day (gaps of 21 to 24 hours), which is why the threshold went from 12 to 30 hours on 2026-12-03. This is GitHub's own scheduler being best-effort (worse for lower-traffic public repos), not a bug here; the cron offset (`:17`, away from the top of the hour) is already the one mitigation GitHub documents. `STALE_MINUTES` has margin above the worst gap observed. README, "Monitoring", has the fix if hourly freshness is ever wanted for real: an external scheduler calling the workflow's `dispatches` API on its own timer, which means handing a GitHub token to a third party — a deliberate choice, not something to add by default.
- Known gap: GitHub disables scheduled workflows of a public repository after 60 days without commits, silencing scrape, backup and monitor together. The README recommends an independent uptime monitor on `/api/health`.

## Neon free quota (incident 2026-10-27)
- The project was paused with "reached its monthly free plan limit" (100 compute-hours, 5 GB transfer, per project: the `dev` branch counts too). While it is paused every database page fails after its cache expires (`/`, `/companies`, `/statistics`; ISR pages like `/market` keep their last good version for a while), `/api/health` answers 503, and the scrape and monitor workflows fail. Data is kept; the project resumes when the quota resets (date on the Neon billing page). Backups: the Sunday workflow artifact, 30 days.
- Mitigations: scrape and workflow cadence 3 hours (above). The monitor stays hourly by the user's decision (each call wakes the compute). Heavy work on the `dev` branch (`--reextract`, `--backfill` of many companies, full-table scans, the links imports) uses real compute; do not start it without the user having checked the usage page, and prefer small runs limited to a few slugs.

## Security and cost safety (security batch)
- **No invoice is possible without a payment method** (Vercel Hobby, Neon Free, public repo; verified in the providers' docs 2026-09-26): overuse blocks features (Hobby 30 days, Neon compute suspends), it never bills. Never make the repository private (Actions minutes) and never add a payment method or an AI/metered API without the user deciding it. No AI SDK, API key or third-party request exists in the code.
- `next.config.ts`: security headers on every response (CSP with `'unsafe-inline'` for scripts and styles because Next and the theme script inline, `frame-ancestors 'none'`, nosniff, referrer, permissions, COOP), `poweredByHeader: false`, and `Cache-Control: public, max-age=0, s-maxage=300, stale-while-revalidate=1800` on `/`, `/companies`, `/statistics` (a custom Cache-Control from the config survives on these dynamic pages; verified with `next start`). The CSP was tested in a browser with a job selected and its listing dialog open, zero violations; the dev server adds `'unsafe-eval'` (React refresh), production does not, so an eval-based test script only works against `next dev`.
- The database is only ever queried with placeholders; the few interpolated pieces (`ORDER[f.sort]`, `limit`, column lists) are constants or clamped numbers; every query parameter is length- and format-limited (`app/page.tsx`, search words 40 chars).
- Optional read-only web role: `scripts/predeploy.mts` uses `DATABASE_ADMIN_URL` for the deploy's migrate/seed when set, so `DATABASE_URL` in Vercel can be a `pg_read_all_data` role created with SQL (README has the steps; roles made with the Neon console's "Add role" are `neon_superuser` members and can write).
- Backup workflow masks its edited (non-pooled) connection string in the public logs with `::add-mask::`. It also masks the password and the host on their own, because a failing `pg_dump` quotes the host and user name rather than the whole string.
- **Build and log sweep (2026-10-03)**: no secret value (database password, host, user, full URL) in the tracked files, in any of the 56 commits, in the build log, in `.next/static` (browser), `.next/server` or `public/`; `/_logs` and `/_src` on the live site redirect to Vercel's login; no source maps are served. Re-run it by building locally and comparing the values from the environment against `.next` and the captured log (print only yes/no, never the values). Findings fixed: the Neon driver was shipping inside a browser chunk because `ResultsBar` imported `SORTS` from `lib/jobs.ts` (no credential exposed, but server code does not belong there) — the sort list now lives in `lib/sorts.ts`, keep client components away from `lib/jobs.ts`, `lib/stats.ts` and `lib/db.ts`; `scrape.yml` checks out with `persist-credentials: false`, since that step runs dependency code with the database secret in its environment.
- **Accessibility** (`docs/ACCESSIBILITY.md` has the audit script and results): search field focus ring, 24 px targets, desktop skip links to `#region-filter` / `#role-preview`, live announcements, and Esc inside the listing dialog no longer clears the selection (it removed the opener and dropped focus). Open items belong to the design batch (map tickers ~3.9:1 in the light theme).
- Load facts: the overview page runs about nine database queries per uncached view; any view keeps the Neon compute awake for five minutes, and 100 free compute-hours are about 55% of a month at 0.25 CU, so an uptime monitor must not poll `/api/health` every few minutes (each call queries the database). Hourly is fine.

## Globe (replaced the flat Europe map)
- `components/GlobeMap.tsx` (React shell, loaded with `next/dynamic` and `ssr: false` from `MapPanel` because the geometry is ~290 KB) and `components/globeEngine.ts` (plain canvas renderer, no runtime d3): orthographic projection written out by hand, dots on three equal-area lattices over the whole world (1.8° for the whole-globe view, 0.9° when zoomed in, 0.4° when zoomed in a lot; cross-faded from 2.7 and from 5.5 pixels per degree), stored as per-row runs (`runs` = [row, country, first dot, count]; the engine regenerates the dot positions with the same formula as the build script), graticule, decimated outlines, country codes for lit countries that are wide enough on screen. It only redraws while the view moves or something changed. Zoomed in it stays cheap by culling: dots are sorted into 6° cells and a frame only visits the cells that can reach the screen (`thetaMax` from the frame's half diagonal and the globe radius), outlines carry a bounding cap per line, and the CSS glow (`.globe-canvas`, filter `--map-glow`: a 1.5 px drop-shadow at 33% alpha, about 60% of the first version) stays on all the time by the user's choice, also while the view moves. Measured on dev before the glow was reduced: about 2 ms per frame zoomed in, 4 to 6 ms mid-flight (script time only; the browser's filter cost comes on top).
- `lib/geo/world-globe.json` is generated by `node scripts/build-globe.mts` (world-atlas 50m, d3-geo and topojson-client stay dev dependencies; the ISO numeric → alpha-2 table is in the script). Countries without a dot on the lattice (Malta, Luxembourg, Liechtenstein…) get their one label-point dot, so they stay clickable. No Antarctica.
- Picking: the nearest drawn dot within 0.8 dot spacings (at least 5 px) of the pointer; a country is clickable when it is lit in the current scope, selected, or has roles (so Global makes the whole world clickable). Drag rotates, a click without movement picks, +/−/⌖ buttons zoom and reset. Keyboard: an `sr-only` list of country buttons below the canvas; focusing one turns the globe to it.
- View: default over Europe (zoom 2.55 for Europe/EU, i.e. 1.3 raised by two zoom-button steps of 1.4 each, so Europe fills the frame; 1.0 for Global, so the whole sphere shows); the globe flies to the LAST selected country (zoom from its angular size, `viewFor`) and back to the default on de-select or a scope change. `prefers-reduced-motion` jumps instead of flying. Colours are the `--map*` tokens read from the document and re-read when `data-theme` changes.

## Market Insight (`/market`)
- Page `app/market/page.tsx` (revalidate 600, cached like the other data pages, in the sitemap and the top bar), data `lib/market.ts` (`loadMarket()`: register companies + outside companies + `company_links`), types and labels `lib/marketTypes.ts` (no db import, safe for the browser), graph `components/MarketGraph.tsx` (canvas) with its one-off force layout in `components/marketLayout.ts` (fixed seed, ten classification clusters on a ring, companies that are not on the board in the middle; filters only hide, they never move anything).
- Table `company_links` (migration 008): each end is a register company (`from_company`/`to_company`) or an outside name (`from_name`/`to_name`); `kind` = ownership | joint_venture | contract | partnership; `origin` = curated | usaspending. Direction: parent → subsidiary, partner → joint venture, customer or prime → supplier or subcontractor.
- **Curated links** live in `db/seed/links.json` (a register slug or a plain name for each end, a `source_url` for each row, only facts that were checked; rows removed from the file disappear on the next deploy). `scripts/seed.mts` syncs them on every production deploy through `lib/linkSync.ts`.
- **TED links** (`scripts/linksTed.mts`, `npm run links ted`): contract award notices of the last four years that name a European register company as winner (api.ted.europa.eu, no key; search names are the company name or the `ted` list in `db/seed/link-aliases.json`, `ted: []` switches a company off; matching is by normalised substring, longest alias wins). Only buyers that look like space or defence (regex `RELEVANT`: ministries of defence, agencies, observatories, the Commission's DG DEFIS...) count; a register agency (ESA, EUSPA, DLR, CNES...) becomes that node, any other buyer an outside node of type `buyer`. One link per buyer and company (count, years, the largest notice quoted with its value as "notice value, all lots"; values are NOT summed because a notice's value covers every lot and winner), at least two notices or a notice of €3M+, the six biggest buyers per company. Two register companies among the winners of one notice give a `partnership` link. Replaces all `ted` rows on each run.
- **Curated European programme links** (ESA is not on TED): ESA and EU contracts for Galileo, Ariane 6, Vega-C, Moonlight, the LEO cargo return service, ClearSpace-1, the Launcher Challenge and IRIS² are in `db/seed/links.json`, each verified against a source (link `from_type`/`to_type`: `agency`/`buyer` puts an outside end into the public-buyers group). One link per pair and kind, so several programmes with the same company share one note.
- **USAspending links**: `npm run links [curated|usaspending|ted]` (workflow "company links", dispatch only; no argument = all three) reads each company's biggest SUBawards received in the last five years from `api.usaspending.gov` (public domain, no key; `db/seed/link-aliases.json` gives the search terms per slug, `exclude` drops false matches such as "BELL BOEING"), aggregates per prime, and stores register-to-register links plus the five biggest outside primes per company (≥ $0.5M). Replaces all `usaspending` rows on each run. It only sees companies with US federal business, and aliases match at group level (Boeing = all of Boeing), so the page says so. Europe has no equivalent open source yet (TED lists buyer → winner, not company → company; ESA has no API).
- **Running the imports** (`scripts/links.mts`): checks first that migrations 008 and 009 are on the database (otherwise one `::error::` line says to deploy first), then runs curated, USAspending and TED each in its own `step()`, so one failing source does not stop the others; each failure prints a single `::error title=...::` line (it shows as an annotation on the run's summary page, no need to open the log) and the run exits 1 at the end. Both APIs are called with `politeFetch` (retries 429/5xx, 90 s / 60 s timeouts, errors carry the HTTP status and the start of the body). A USAspending search that fails for one company keeps that company's old links and stores the rest; a failing TED search aborts the TED step and keeps the old rows. First production run (2026-11-04) failed after 1 m 49 s with only "exit code 1" visible, which is why this exists. Its real cause: api.usaspending.gov answers 503 now and then and sometimes takes over 90 s (10 of 17 companies failed on the runner; BOEING alone answered 503 for a plain curl a minute later). So the USAspending step asks every 1.5 s, retries a failing search 3 times with 20/40/60 s pauses (not for 4xx other than 429), reads 3 pages per term, stops after three companies in a row fail, and `npm run links usaspending <slug…>` (workflow inputs `source` and `slugs`) redoes just some companies. Expect a full USAspending pass to take 10 to 25 minutes; the workflow timeout is 40.
- **View**: CLUSTERS only (`MarketGraph.tsx` shell with the filters and the detail panel, `MarketClusterView.tsx` canvas, `marketLayout.ts` force layout, `marketShared.ts` helpers with `groupOf`: ten classifications plus `buyers` and `outside`). A flow view (buyers → primes → systems → parts) and a sector-by-sector matrix were built and tried on 2026-10-27 and dropped on the user's choice; they are in git history only if committed, otherwise gone.
- **Cluster diagram look**: the page's ink (yellow at night) for company names and cluster names, the terminal colour of the globe (`--map`, green at night, red by day; `--map-selected` when active) only for nodes and arrows. Each cluster is named by a callout like in a technical drawing (leader line from the circle's edge, a shelf with the name above it, running outwards on the cluster's side; the two inner clusters point down and sideways). Panning is clamped (`clampView`): a diagram that fits the frame stays inside it with room for the callouts, a zoomed-in one cannot leave the frame. Line weights: ownership and joint ventures heavy, contracts thin (legend and canvas), partnerships dotted. Source links are only rendered when they start with `https://` (`safeUrl`).
- Design choices from the dataviz guidance: ten classifications are too many hues for a legend, so a company's class is carried by its cluster and the class name written on the ring, nodes use the site's single ink colour; link types differ by line style (solid, dashed, dotted) not colour; there is a table view of every link and a company picker for keyboard use.

## Canvas text (bug log 15 and 16)
- Every text drawn on a canvas gets a halo (a stroke of the page colour under the fill). Set `ctx.lineJoin = "round"` (the globe's tickers and the cluster diagram do): with the default miter join the halo grows long spikes at sharp letter corners (A, N, W...), which looked like black scratches over yellow text. Resetting the canvas size resets the context state, so set it after `canvas.width = ...`. The static-font and solid `--dim` experiment of bug log 15 was a wrong guess and was reverted.

## Bug log 16 notes (49 new companies)
- Dawn Aerospace moved its job board from Greenhouse (`job-boards.anz.greenhouse.io`) to Workable (`{account: "dawnaerospace"}`), changed 2026-12-03.
- 37 are scraped, 12 are register-only (`source_type: "none"`, `active: false`): Satlantis, SatRec Initiative, Warpspace, Milbank, NEO Space Group, Gilat (no careers page or no job list), Dhruva Space (no openings), Nexat (not hiring), Nara Space (empty board), Stellant Systems (iCIMS answers 405 to a plain client, a bot wall), MHI Launch Services (its board is MHI's US group, no aerospace/defence roles and no field to filter on), Kratos (careers page embeds Submit4Jobs = Pereless "ATS on Demand"; its `getJobs` service answers a generic error page for every request, also from the real embed, so nothing is readable).
- New adapters: **`traffit`** (custom kind, CloudFerro; `{host, default_country}`, `GET /public/job_posts/published`, geolocation field is a JSON string) and **`amazon-jobs`** (custom kind, `lib/adapters/amazon.ts`: amazon.jobs `search.json` queried per `queries`, kept when team label matches `team_regex` or title/text matches `text_regex`; used for "AWS & Amazon Leo").
- Adapter extensions: `jibe` takes `brand_field`/`brand_regex` (EchoStar's board also holds the DISH TV roles); `talentbrew` resolves job URLs against `base` and knows a second markup (L3Harris, cap 250 pages); `eightfold` reads "Country-City" locations (`EUROPE_BY_NAME`, Northrop Grumman uses `domain: "ngc.com"` and is scoped to Europe); `hron` also parses the card theme (Space Inventor); `link-list` has `page_start` (first `{n}`, 0 for a zero-based pager: TNO).
- `splitList` in `lib/location.ts` also splits on "&", "and", "or" ("Belgium & France", "France, Germany or Poland") when every part is a known country or city.
- **Liebherr Aerospace** no longer has a `default_country`: the division spans DE/FR/BR, and the hint used to overwrite the right country on every run. The posting's own country field wins, `source_config.entity_countries` (legal-entity name fragment -> ISO, e.g. "Toulouse" -> FR) covers jobs whose page has not been read yet, an unknown entity stays unlabelled. The language code in a Liebherr job URL (`85438-de-…`) is NOT a country.
- Scoping choices: TNO uses the site's own "Vakgebied" facets (Defence/Safety & Security, Electromagnetics & Military operations, Space Systems; 21 of ~56 roles); Astrolight and SATIM link to LinkedIn / rocketjobs.pl and only have the card text; Spacebridge has no default country (its Europe/LATAM roles stay without one).
- Market Insight: Orbitworks (Abu Dhabi) is a curated joint venture of Loft Orbital and Marlan Space (`db/seed/links.json`). USAspending aliases (`db/seed/link-aliases.json`) were added for the new companies that actually appear as subaward recipients (probed 2026-11-11): northrop-grumman, l3harris (also "L3 TECHNOLOGIES"), firefly-aerospace, sierra-space, kratos, muon-space, echostar (+ "HUGHES NETWORK SYSTEMS"), comtech, aws ("AMAZON WEB SERVICES"), stellant-systems. Probed with no result and therefore left out: Astranis, Vast, Katalyst, K2 Space, iRocket, Elveo, Northwood Space, Starcloud, Archangel Lightworks, Satellogic, Hypersonica (add a term when one shows up). Terms are substring matches on the upper-cased name and the first alias that matches wins, so a new term must not be contained in another company's name.
- Space42 (Oracle Recruiting) has one job; its site answers Cloudflare 403 to the logo download, so the logo is the user's 52 px screenshot (`LOCAL.space42`, slightly soft when enlarged).

## Bug log 13 notes
- **Experience, "loose mode"** (`lib/experience.ts`): a year figure with no experience wording around it ("5+ years developing flight software", Blue Origin/SpaceX style) used to be ignored, which also dropped real requirements. It now counts when it is up to `LOOSE_CAP` (10) years AND is written like a requirement ("N+", "at least/minimum N", a range "3-5"); a bare "5 years" still needs experience wording, and a residency/contract/assignment word before or after ("5+ years residency", "a 2 years assignment", "4-year research contract", "for 1 year") vetoes it. Company heritage is nearly always bigger than 10 ("25+ years developing…"), so the cap filters most of it; the earlier noise cues still apply. Numbers are matched with a lookbehind so "100 years" no longer reads as "00 years" and "1.5 years" is not read as "5 years". Cases live in `scripts/check-experience.mts`; after deploying run the workflow with option "reextract".
- **Blackswan Space**: no more `default_country` (it put every job into Luxembourg, the HQ, although the PDF names Vilnius or London). The place is read from the PDF text (`text_location_regex` "Job Location: …"); `link-list` now also turns " or " into a list separator, strips a trailing full stop and applies `location_strip` ("Vilnius city center" → "Vilnius") to a text-derived place.
- **New companies**: cosine (link-list, WordPress vacancy cards; `id_regex` takes the number at the end of the vacancy URL because the same title exists at two offices), Space Cargo Unlimited (register-only), Covenant (new **`comeet`** adapter, below), OhmSpace (link-list; `place_countries` maps Southampton → GB), QSR Consulting (link-list on a Wix repeater: these are placements for unnamed clients, there is no page per job so every listing links to the opportunities page; `place_aliases` turns "Alemanha" into Germany and "Portugal (Coimbra)" into "Coimbra, Portugal"), Axiom Space (plain Workday tenant `axiomspace`/wd5/`External_Career_Site`), EDGX (link-list on its Webflow `/jobs/<slug>` cards). The companies listed on spacecareers.starseu.net could not be read: the site answers every non-browser request with a Cloudflare challenge ("don't fight it").
- **`lib/adapters/comeet.ts`** (`{url}` = the company's `www.comeet.com/jobs/<company>/<id>` page): the page embeds all open positions as `COMPANY_POSITIONS_DATA = [...]`, listing text and `location.name` included, so one request covers the board (no detail fetch). "General Application" entries are dropped by `isEvergreen`.
- **Language filter** (`?lang=de,en`, Advanced › Language of the listing): `lib/language.ts` guesses the language of a listing from its text by counting characteristic function words per language (en de fr es it pt nl pl sv da no fi cs; a few letters add evidence; Danish and Norwegian are not compared with each other; a text under 200 characters, i.e. a title only, needs less evidence) and returns null when unsure, which keeps a job out of the filter rather than in the wrong language. Stored in `jobs.language` (migration 007): set when a text is read (scrape, text top-up, `--reextract`), a new job without text gets a title-only guess. Hungarian and other languages are not detected (null).
- **Role type filter** (`?role=engineering,software`, Advanced › Role type): `lib/roles.ts` derives one of nine types from the title (then from the source's department) with ordered rules (first match wins: student, sales/marketing, finance-legal-HR, management, technician, software, science, engineering, production-operations, else other). Stored in `jobs.role_type` (migration 007), set on every scrape; the types are intentionally coarse. Title-only, so a title that names neither a function nor a trade ("Specialist") ends in "other".
- `npm run scrape -- --reextract` now also recomputes language and role type (and goes through jobs without a stored text for the role type); the text top-up (`fillTexts`) now updates language and experience from the text it just stored (before, experience stayed a title estimate until the next reextract). Both pages of 100 rows because texts are large.
- **Statistics, roles over time**: the chart card is now a client component (`components/Timeline.tsx`) with a region switch (Global / Europe / EU, `REGIONS` in `lib/stats.ts`, one query per region) and two views: "Daily net" bars (added minus removed per day, the part that was invisible at the scale of the full open-roles line) and the open-roles line, whose axis is now zoomed onto the data instead of starting at 90% of the EU minimum.

## Bug log 12 notes
- **"Home office" is not "remote".** `lib/location.ts`'s `remote` flag used to treat any "Homeoffice"/"home office" mention as fully remote; German employers mostly use it to mean "this role also allows working from home", listed next to a real office (Indra Avitech: almost every posting). It now only counts on its own when nothing else in the location resolved to a real city; "remote" and "work from home" still always count.
- **`lib/experience.ts`**: a number now also counts as experience context when a preposition follows it directly ("3-5 years **in** FP&A", no literal word "experience" — Loft Orbital), but not "of" on its own ("20 years **of** electro-optical innovation" is company heritage, not a requirement — Rocket Lab); `more than`/`building on`/`backed by`/`with over`/`boasts` and `who have`/`who has` (third-person: "people who have 20+ years…", describing colleagues, not the candidate) were added as noise-before cues for the same reason. Cases live in `scripts/check-experience.mts`.
- **`npm run scrape -- --reextract` bug fixed**: it used to skip a job whenever the fresh recompute came back empty, even if the job had a (now-recognised-as-wrong) stored value — so a bug fix in `experience.ts` could never clear a wrong number, only replace it with a different wrong number. It now clears to null too when the full stored text genuinely yields nothing.
- Statistics baseline was manually reset once, 2026-09-30: `delete from scrape_runs where started_at < '2026-09-25T00:00:00Z'` (the baseline query is `min(finished_at)` per company over `scrape_runs`, see `lib/stats.ts`; deleting the older rows moves it forward). Covers only the initial setup/testing days; not part of the regular pipeline. This only affects the ADDED/REMOVED figures — the "OPEN ROLES OVER TIME" chart is a separate query (see next line) and needed its own fix.
- **The timeline chart's earliest day is a code-level floor, not a data question**: `lib/stats.ts`'s `CHART_FLOOR` (`2026-09-25`) keeps the "OPEN ROLES OVER TIME" chart from ever starting before that date, however far back `jobs.first_seen_at` actually goes. Without it the chart's first days show the steep ramp from "a handful of companies" to "the full list", which makes every later day's real change look flat by comparison at that scale. It stops doing anything once the 30-day window moves past it on its own.
- New companies: **AIKO** (personio, `aiko-1.jobs.personio.com`; logo supplied by the user on a second try, `LOCAL.aiko` in `scripts/fetch-logos.mts` — it is already a square icon with its own gradient background, so unlike most `LOCAL` entries it is placed as-is, no `key`), **Tumbleweed** (link-list, Delft-based; the site's `<title>` has two separators — `"X — Careers | Tumbleweed"` — so `title_tag` gave "X - Careers"; left unset to fall back to the h1, which is clean; the location chip is always the one right before the last chip in its row, whatever comes earlier in the row — `location_regex` anchors from the end, not a fixed position, because an internship posting has an extra "Duration: …" chip up front), **ESSP** (link-list, Toulouse; logo supplied by the user, `LOCAL.essp` in `scripts/fetch-logos.mts`), **Exostaff** (link-list, Darmstadt/WordPress; `link_regex` must exclude `/vacancies/feed/`, its own RSS autodiscovery link, which otherwise reads as a fake "Vacancies" posting — belt-and-suspenders `title_skip` too), **Liebherr Aerospace** (own adapter, see below).
- **Evaluated, not added this round** (bug log 12 asked to weigh effort against a company's size before adding it): Starion sits behind a JS bot-check page (`don't fight it`); EJR-Quartz's vacancies are unstructured prose on one page with locations only stated mid-sentence, too little structure for 1-2 open roles at a time; BIP is general consulting, not space-specific, and huge (matches the user's own "maybe don't scrape"). Terma and Serco are real, larger companies but each needs a genuinely new adapter (Terma: an older, client-rendered SuccessFactors "classic" site, a different flavour from the `successfactors.ts` Career-Site-Builder family already supported; Serco: Phenom People, a platform not in the adapter roster yet, tenant/domain parameter for its JSON API not yet found) — worth building, just not a same-session add; register-only for now.

## `lib/adapters/liebherr.ts` (Liebherr Aerospace, added bug log 12)
The Liebherr Group runs one shared job-listing platform (`liebherr.com/.../careers/job-vacancies-<id>`) across all 13
Liebherr divisions and every "Liebherr-&lt;X&gt;" legal entity worldwide — the SSR page itself defaults to one country
(whichever the URL's locale implies) and ignores query-string overrides entirely. The real scoping mechanism is the
site's own facet filter links (`?filter=<id>;<id>`, ids from the site's own "Division"/"Country"/… facets), which an
internal list API (`/_api/app/job/list_page/<locale>/<page>/<size>?detailPageId=<id>&filter=<ids>&term=&jobcountry=`)
honours properly, worldwide, once given just the division id — found via the built-in browser's network log while
clicking the real filter UI, not documented anywhere. Two further quirks, both verified against the live site: the
list API pages at a fixed 10 results once the page index is anything but 1, whatever size is asked for, so paging
always asks for 10; and `source_config.company_prefix` (`"Liebherr-Aerospace"`, matched hyphen-or-space-normalized so
it also catches `"Liebherr Aerospace Brasil Ltda."`) is needed because the "Aerospace and transportation systems"
division bundles the aerospace business together with Liebherr's separate rail/transportation-systems entities under
one facet. A job's own "Country" field (`data-testid="jdp-infobox-detail-country"` on its detail page) is in whatever
language that posting was authored in, not the browsing locale (`COUNTRY_LABELS` in the adapter has the ones actually
seen: German, French, Portuguese); the listing text comes from the same detail page (`data-testid="jdp-section"`,
detail-gated like Workday, 30 per cron run, 300 with `--backfill`). `source_config.detail_page_id` is the numeric
suffix on every job detail URL for that locale (from a sample job's own `jobDetailPageUrl`).

## Bug log 11 notes (visual)
- Dark theme yellow is `#feda49` (was `#ffcc00`; also in the icons and the share image). The light theme's map colours are in the `--map*` tokens of `app/globals.css` (see the last light-theme note below).
- Map intensity: active-listing countries `--map-eu`/`--map-europe` are about 20% stronger than before, countries without listings (`data-empty`, opacity 0.41) about 10% stronger, greyed-out and selected ones unchanged.
- Light theme map (final; grey/orange, vibrant red and sky blue were tried and dropped): glassy white card, the original terminal red `#d4001f` (`--map*` tokens), yellow country codes `--map-ticker: #ffd21f` with a dark red outline (`--map-ticker-outline`, needed to read on white; none in the dark theme), a conservative glow on the dots (`--map-glow`) and on the card's heading, readout, buttons and switch (`--map-ui-glow`, rule `.map-card h2/p/button`), and a glow around the map's inner frame (`--map-frame-glow`, red in light, green in dark).
- Country tickers use `--map-ticker` (dark: the page's yellow, light: a lighter blue `#2a55c5`).
- Country outlines: `--map-border` in `globals.css`, drawn by the globe (`components/globeEngine.ts`; the flat map's `SHOW_BORDERS` switch is gone, see "Globe" below).
- OHB Sweden (`ohb-sweden`, teamtailor `careers.ohb-sweden.se`, satellites, SE) added. Its feed says Kista; `source_config.place_aliases` (`{"Kista": "Stockholm"}`, applied to `location_raw` in `scrapeCompany`) makes the listings say Stockholm. Ticker codes: now drawn by the globe for lit countries wide enough on screen (see "Globe"); the border colour is 20% fainter (`--map-border`).

## Bug log 10 notes
- **Known jobs keep their place.** A source that does not re-read a known job's page (link-list, detail-gated adapters) reports no `location_raw` for it; `scrapeCompany` then passes no location at all instead of the source's `default_country` hint, and the upsert keeps the stored `location_raw`, countries and cities. Before, the hint overwrote them on the second run (Esyen's Madrid job turned Italian). Rows damaged that way heal when their page is read again: `update jobs set details_checked_at = null` for the company, then a scrape.
- `lib/location.ts` also reads "City (Country)" and "City/Hybrid (Country)" and splits comma lists of countries ("Italy, France, Germany, Spain") or of known cities ("Prague, Munich") into separate places.
- User-facing wording says "refresh", not "scrape" (site pages and footer); code, workflows, env names and docs keep the technical word.

## Bug log 8 notes
- **Search** (`where()` in `lib/jobs.ts`): every word of the query must match the job title or one of its cities (`location_city`, `location_cities`), so "embedded engineer munich" works.
- **Classification** (renamed from "sector" everywhere, bug log 8): UI wording (overview filters and preview, register, Statistics), URL parameter `classification`, code (`lib/classifications.ts`, `classificationLabel`, `Filters.classification`), seed key and the database column (`companies.classification`, migration 006). Only the industry-sense word "sector" in About prose is untouched.
- **link-list `text_location_regex`**: takes the place from the listing text when the list doesn't carry one (Neuraspace's PDFs state "LOCATION: Munich – Germany; Coimbra – Portugal; …"); the dash between city and country becomes a comma. It only applies when a listing text is read, so re-reading existing jobs needs `update jobs set details_checked_at = null` for that company and a `--backfill`.
- Arx Robotics is a plain Greenhouse board (`arxroboticsgmbh`, EU-hosted but the public API answers on boards-api.greenhouse.io).
