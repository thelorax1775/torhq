import type { ArrAdapter, ArrCandidateWithService, ArrFlavor, ArrParseResult } from "../adapters/arr.js";
import type { GeminiAdapter } from "../adapters/gemini.js";


const KIND_TO_SERVICE: Record<string, ArrFlavor> = { movie: "radarr", tv: "sonarr", music: "lidarr" };

const SERVICE_ORDER: ArrFlavor[] = ["radarr", "sonarr", "lidarr"];

export type IdentifySource = "arr-parse" | "gemini" | "none";

export interface Identification {
  release: string;
  source: IdentifySource;
  service: ArrFlavor | null;
  title?: string;
  year?: number;
  seasonNumber?: number;
  libraryId: number | null;
  libraryTitle?: string;
  candidates: ArrCandidateWithService[];
  confidence: number;
  detail: string;
}

export interface IdentifyDeps {
  arrs: Partial<Record<ArrFlavor, ArrAdapter>>;
  gemini?: GeminiAdapter | null;
  now?: () => number;
}

function unidentified(release: string, detail: string): Identification {
  return { release, source: "none", service: null, libraryId: null, candidates: [], confidence: 0, detail };
}

async function parseAll(
  arrs: IdentifyDeps["arrs"], release: string,
): Promise<ArrParseResult[]> {
  const entries = SERVICE_ORDER.map((s) => [s, arrs[s]] as const).filter(([, a]) => !!a);
  const settled = await Promise.allSettled(entries.map(([, a]) => a!.parse(release)));
  const out: ArrParseResult[] = [];
  settled.forEach((r) => {
    if (r.status === "fulfilled" && r.value && r.value.title.trim()) out.push(r.value);
  });
  return out.sort((a, b) => SERVICE_ORDER.indexOf(a.service) - SERVICE_ORDER.indexOf(b.service));
}

function lookupTerm(title: string, year?: number): string {
  return year ? `${title} ${year}` : title;
}

const SOFTWARE_MARKERS =
  /(^|[^a-z0-9])(amd64|x86[_-]?64|i[36]86|aarch64|winx64|keygen)([^a-z0-9]|$)/i;

const SOFTWARE_EXTENSIONS = /\.(exe|msi|apk|deb|rpm|dmg)$/i;

const AMBIGUOUS_MARKERS = /(^|[^a-z0-9])(installer|setup|lts)([^a-z0-9]|$)/i;

const RELEASE_YEAR = /(^|[^a-z0-9])(19|20)\d{2}([^a-z0-9]|$)/;
const VIDEO_TAGS =
  /(^|[^a-z0-9])(\d{3,4}p|bluray|blu-ray|bdrip|brrip|web-?dl|webrip|hdtv|dvdrip|remux|hdrip|x26[45]|h\.?26[45]|hevc|xvid)([^a-z0-9]|$)/i;

export function looksLikeSoftware(release: string): boolean {
  if (SOFTWARE_MARKERS.test(release) || SOFTWARE_EXTENSIONS.test(release.trim())) return true;
  if (!AMBIGUOUS_MARKERS.test(release)) return false;
  return !(RELEASE_YEAR.test(release) && VIDEO_TAGS.test(release));
}

const IDEOGRAPHIC = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function tokens(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter((t) => t.length > 1 || IDEOGRAPHIC.test(t));
}

export function plausibleMatch(searched: string, candidate: string): boolean {
  const a = tokens(searched);
  const b = tokens(candidate);
  if (!a.length || !b.length) return false;

  const an = a.join(" ");
  const bn = b.join(" ");
  if (an === bn || bn.includes(an)) return true;

  const shared = a.filter((t) => b.includes(t)).length;
  return shared / a.length >= 0.6;
}

interface LookupOutcome {
  candidates: ArrCandidateWithService[];
  failed: boolean;
}

async function candidatesFor(
  arr: ArrAdapter | undefined, service: ArrFlavor, query: string, title: string,
): Promise<LookupOutcome> {
  if (!arr) return { candidates: [], failed: true };
  try {
    const raw = await arr.searchCandidates(query);
    return {
      candidates: raw
        .filter((c) => plausibleMatch(title, c.title))
        .slice(0, 8)
        .map((c) => ({ ...c, service })),
      failed: false,
    };
  } catch {
    return { candidates: [], failed: true };
  }
}

export async function identifyRelease(
  release: string, deps: IdentifyDeps,
): Promise<Identification> {
  const name = release.trim();
  if (!name) return unidentified(release, "empty release name");

  const software = looksLikeSoftware(name);

  let parsed: ArrParseResult[] = [];
  try {
    parsed = software ? [] : await parseAll(deps.arrs, name);
  } catch {
    parsed = [];
  }

  const matched = parsed.find((p) => p.matchedId != null);
  if (matched) {
    return {
      release, source: "arr-parse", service: matched.service,
      title: matched.matchedTitle ?? matched.title,
      year: matched.year,
      seasonNumber: matched.seasonNumber,
      libraryId: matched.matchedId,
      libraryTitle: matched.matchedTitle,
      candidates: [],
      confidence: 1,
      detail: `${matched.service} matched this to "${matched.matchedTitle ?? matched.title}" in its library`,
    };
  }

  const readable = parsed.find((p) => p.title.trim());
  let parseNote = "";
  if (readable) {
    const term = lookupTerm(readable.title, readable.year);
    const { candidates, failed } = await candidatesFor(deps.arrs[readable.service], readable.service, term, readable.title);
    if (failed) {
      return {
        release, source: "arr-parse", service: readable.service,
        title: readable.title, year: readable.year, seasonNumber: readable.seasonNumber,
        libraryId: null, candidates: [], confidence: 0.4,
        detail: `${readable.service} parsed this as "${term}", but its lookup returned nothing`,
      };
    }
    if (candidates.length) {
      return {
        release, source: "arr-parse", service: readable.service,
        title: readable.title,
        year: readable.year,
        seasonNumber: readable.seasonNumber,
        libraryId: null,
        candidates,
        confidence: 0.7,
        detail: `${readable.service} parsed this as "${term}" — not in your library yet`,
      };
    }
    parseNote = ` (${readable.service} read it as "${term}", which matched nothing)`;
  }

  if (!deps.gemini) {
    return unidentified(
      release,
      software
        ? "this looks like software, not media, and Gemini is not configured to confirm it"
        : `no *arr could identify this name${parseNote}, and Gemini is not configured`,
    );
  }

  let guess;
  try {
    guess = await deps.gemini.identify(name);
  } catch (e) {
    return unidentified(release, `no *arr could identify this name${parseNote}, and Gemini failed: ${(e as Error).message}`);
  }
  if (!guess) {
    return unidentified(release, `neither the *arr parsers nor Gemini could identify this${parseNote}`);
  }

  const service = KIND_TO_SERVICE[guess.kind];
  if (!service) return unidentified(release, "Gemini could not tell what kind of thing this is");

  const term = lookupTerm(guess.title, guess.year);
  const { candidates } = await candidatesFor(deps.arrs[service], service, term, guess.title);
  return {
    release, source: "gemini", service,
    title: guess.title,
    year: guess.year,
    seasonNumber: guess.season,
    libraryId: null,
    candidates,
    confidence: guess.confidence,
    detail: candidates.length
      ? `Gemini read this as "${term}"${guess.reasoning ? ` — ${guess.reasoning}` : ""}`
      : `Gemini read this as "${term}", but ${service}'s lookup returned nothing`,
  };
}

const TTL_MS = 30 * 60 * 1000;
const cache = new Map<string, { at: number; value: Identification }>();

export function cachedIdentify(
  release: string, deps: IdentifyDeps,
): Promise<Identification> {
  const now = deps.now?.() ?? Date.now();
  const hit = cache.get(release);
  if (hit && now - hit.at < TTL_MS) return Promise.resolve({ ...hit.value, release });
  return identifyRelease(release, deps).then((value) => {
    if (value.source !== "none") cache.set(release, { at: now, value });
    return value;
  });
}

export function resetIdentifyCache(): void {
  cache.clear();
}
