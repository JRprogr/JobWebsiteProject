import { htmlToText } from "../text.ts";
import type { Adapter, Company, DetailFetcher, NormalizedJob } from "../types.ts";
import { configString, getJson, isEvergreen } from "./http.ts";
import { sleep } from "../pool.ts";

// amazon.jobs: the site's own search service (GET /en/search.json) returns the whole posting, text included, 100 per page. Amazon lists
// ~20,000 roles, almost none of them in space, so source_config narrows it: `queries` are searched one after the other and a result is kept
// when its team label matches `team_regex` (Amazon Leo, formerly Project Kuiper: "team-project-kuiper") or its title or text matches
// `text_regex` (AWS Ground Station, satellites...). Used as the custom kind "amazon-jobs".
//   source_config {kind, queries: string[], team_regex?, text_regex?, default_country}
type Posting = {
  id_icims: string;
  title: string;
  job_path: string;
  normalized_location?: string | null;
  city?: string | null;
  job_category?: string | null;
  posted_date?: string | null;
  description?: string | null;
  basic_qualifications?: string | null;
  preferred_qualifications?: string | null;
  primary_search_label?: string | null;
  team?: { label?: string | null } | null;
};

const BASE = "https://www.amazon.jobs";
const PER_PAGE = 100;

function cfg(company: Pick<Company, "slug" | "source_config">) {
  const c = company.source_config;
  const queries = Array.isArray(c.queries) ? c.queries.filter((q): q is string => typeof q === "string") : [];
  if (queries.length === 0) throw new Error(`${company.slug}: source_config.queries missing`);
  const re = (key: string) => (typeof c[key] === "string" ? new RegExp(c[key] as string, "i") : null);
  return { queries, team: re("team_regex"), text: re("text_regex"), kind: configString(c, "kind", company.slug) };
}

async function search(query: string): Promise<Posting[]> {
  const out: Posting[] = [];
  for (let offset = 0; offset < 3000; offset += PER_PAGE) {
    const url = `${BASE}/en/search.json?base_query=${encodeURIComponent(query)}&result_limit=${PER_PAGE}&offset=${offset}&sort=recent`;
    const res = await getJson<{ hits: number; jobs: Posting[] }>(url);
    out.push(...res.jobs);
    if (res.jobs.length < PER_PAGE || offset + PER_PAGE >= res.hits) break;
    await sleep(300);
  }
  return out;
}

const bodyText = (p: Posting) =>
  htmlToText([p.description, p.basic_qualifications ? `Basic qualifications\n${p.basic_qualifications}` : "", p.preferred_qualifications ? `Preferred qualifications\n${p.preferred_qualifications}` : ""].filter(Boolean).join("\n\n"));

async function relevant(company: Company): Promise<Posting[]> {
  const k = cfg(company);
  const byId = new Map<string, Posting>();
  for (const q of k.queries) {
    for (const p of await search(q)) {
      const team = `${p.team?.label ?? ""} ${p.primary_search_label ?? ""}`;
      if ((k.team && k.team.test(team)) || (k.text && k.text.test(`${p.title} ${p.description ?? ""}`))) byId.set(p.id_icims, p);
    }
  }
  return [...byId.values()];
}

export const amazonDetail: DetailFetcher = async (company, job) => {
  const found = (await search(job.external_id)).find((p) => p.id_icims === job.external_id);
  return found ? bodyText(found) || null : null;
};

export const amazonJobs: Adapter = async (company, ctx) =>
  (await relevant(company))
    .filter((p) => !isEvergreen(p.title))
    .map((p): NormalizedJob => {
      const posted = p.posted_date ? Date.parse(p.posted_date.replace(/\s+/g, " ")) : NaN;
      return {
        external_id: p.id_icims,
        title: (ctx.known.get(p.id_icims) ?? p.title).trim(),
        location_raw: p.normalized_location ?? p.city ?? null,
        remote: false,
        department: p.job_category ?? null,
        url: `${BASE}${p.job_path}`,
        salary_min: null,
        salary_max: null,
        salary_currency: null,
        posted_at: Number.isNaN(posted) ? null : new Date(posted).toISOString(),
        description: ctx.known.has(p.id_icims) ? null : bodyText(p),
      };
    });
