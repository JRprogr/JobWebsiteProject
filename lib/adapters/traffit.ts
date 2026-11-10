import { countryName } from "../geo.ts";
import { htmlToText } from "../text.ts";
import type { Adapter, Company, DetailFetcher, NormalizedJob } from "../types.ts";
import { configString, getJson, isEvergreen } from "./http.ts";

// Traffit (a Polish ATS: <account>.traffit.com): GET /public/job_posts/published lists every open post with its text, one request for the
// whole board. Used as the custom kind "traffit" (CloudFerro). source_config {kind, host, default_country}.
type Value = { field_id?: string; value?: unknown };
type Post = {
  id: number;
  url: string;
  valid_start?: string | null;
  advert?: { name?: string; values?: Value[]; locations?: unknown };
};

const api = (company: Pick<Company, "slug" | "source_config">) => `https://${configString(company.source_config, "host", company.slug)}/public/job_posts/published`;

const value = (p: Post, field: string): unknown => p.advert?.values?.find((v) => v.field_id === field)?.value;

// every text field of the advert (description, requirements, offer...) in the order the employer gave them
function bodyText(p: Post): string {
  return (p.advert?.values ?? [])
    .filter((v) => typeof v.value === "string" && v.field_id !== "geolocation")
    .map((v) => htmlToText(String(v.value)).trim())
    .filter(Boolean)
    .join("\n\n");
}

type Geo = { locality?: string; iso?: string; country?: string };

// the geolocation field is a JSON string; the advert's `locations` array carries the same data as objects
function geo(p: Post): Geo | null {
  const raw = value(p, "geolocation");
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as Geo;
    } catch {
      /* fall through to locations */
    }
  }
  const first = Array.isArray(p.advert?.locations) ? (p.advert.locations[0] as Geo | undefined) : undefined;
  return first ?? null;
}

function place(p: Post): string | null {
  const g = geo(p);
  if (!g) return null;
  const country = g.iso ? countryName(g.iso.toUpperCase()) : g.country;
  return [g.locality, country].filter(Boolean).join(", ") || null;
}

export const traffitDetail: DetailFetcher = async (company, job) => {
  const found = (await getJson<Post[]>(api(company))).find((p) => String(p.id) === job.external_id);
  return found ? bodyText(found) || null : null;
};

export const traffit: Adapter = async (company, ctx) =>
  (await getJson<Post[]>(api(company)))
    .filter((p) => p.advert?.name && !isEvergreen(p.advert.name))
    .map((p): NormalizedJob => {
      const id = String(p.id);
      const posted = p.valid_start ? Date.parse(p.valid_start.replace(" ", "T") + "Z") : NaN;
      return {
        external_id: id,
        title: (ctx.known.get(id) ?? p.advert!.name!).trim(),
        location_raw: place(p),
        remote: false,
        department: null,
        url: p.url,
        salary_min: null,
        salary_max: null,
        salary_currency: null,
        posted_at: Number.isNaN(posted) ? null : new Date(posted).toISOString(),
        description: ctx.known.has(id) ? null : bodyText(p),
      };
    });
