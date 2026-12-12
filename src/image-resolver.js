const MIN_LEGACY_SOURCE_SCORE = 45;
const AUTO_ACCEPT_CONFIDENCE = 0.9;
const REVIEW_ACCEPT_CONFIDENCE = 0.7;
const CLEAR_WIN_GAP = 0.12;
const ANILIST_REQUEST_GAP_MS = 900;
const ANILIST_RATE_LIMIT_BACKOFF_MS = 60 * 1000;
export const DEFAULT_RESOLVER_ORDER = [
  "tmdb",
  "anilist"
];
const ANILIST_QUERY = `
  query PairwiseRankerMediaSearch($search: String) {
    anime: Page(perPage: 5) {
      media(search: $search, type: ANIME) {
        id
        type
        seasonYear
        popularity
        title { romaji english native }
        synonyms
        coverImage { large medium }
      }
    }
    manga: Page(perPage: 5) {
      media(search: $search, type: MANGA) {
        id
        type
        seasonYear
        popularity
        title { romaji english native }
        synonyms
        coverImage { large medium }
      }
    }
  }
`;
let aniListQueue = Promise.resolve();
let lastAniListRequestAt = 0;
let aniListBackoffUntil = 0;

export async function findImage(name, options = {}) {
  const skipUrls = new Set((options.skipUrls || []).map(canonicalImageUrl));
  const resolution = await resolveImage(name, { ...options, skipUrls });
  return resolution.match ? resolutionToImage(resolution) : null;
}

export async function resolveImage(name, options = {}) {
  const skipUrls = options.skipUrls instanceof Set
    ? options.skipUrls
    : new Set((options.skipUrls || []).map(canonicalImageUrl));
  if (options.imageMode === "games") {
    const title = String(name || "").trim();
    return resolveGameImage(name, { title, type: "game" }, skipUrls);
  }
  const hint = parseMediaHint(name);
  const sourceKeys = orderedSourceKeys(options.sourceOrder);
  const candidates = [];
  const explicitAnime = hint.type === "anime" || hint.type === "manga";
  const explicitMovieTv = hint.type === "movie" || hint.type === "tv";
  const tmdbIndex = sourceKeys.indexOf("tmdb");
  const aniListIndex = sourceKeys.indexOf("anilist");

  if (!explicitAnime && tmdbIndex >= 0) {
    candidates.push(...await safeCollectCandidates("tmdb", hint, tmdbIndex, options, skipUrls));
    const tmdbResolution = rankResolution(name, hint, candidates, sourceKeys);
    if (tmdbResolution.match || explicitMovieTv) return tmdbResolution;
  }

  if (aniListIndex >= 0 && !explicitMovieTv) {
    candidates.push(...await safeCollectCandidates("anilist", hint, aniListIndex, options, skipUrls));
  }

  return rankResolution(name, hint, candidates, sourceKeys);
}

async function resolveGameImage(input, hint, skipUrls) {
  const url = new URL("https://www.cheapshark.com/api/1.0/games");
  url.searchParams.set("title", hint.title);
  url.searchParams.set("limit", "10");
  const normalizedTitle = simplifyText(hint.title);
  const candidates = new Map();
  try {
    const data = await fetchJson(url);
    for (const game of Array.isArray(data) ? data : []) {
      // Do not let similarly named sequels or remakes inherit another game's cover.
      if (!game.gameID || !normalizedTitle || simplifyText(game.external) !== normalizedTitle) continue;
      const steamId = /^\d+$/.test(game.steamAppID) ? game.steamAppID : "";
      const cover = steamId ? `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${steamId}/library_600x900.jpg` : "";
      const posterUrl = [cover, game.thumb].find(
        (uri) => typeof uri === "string" && uri.startsWith("https://") && !skipUrls.has(canonicalImageUrl(uri))
      );
      const id = steamId ? `steam:${steamId}` : `cheapshark:${game.gameID}`;
      candidates.set(id, {
        id, title: game.external, provider: posterUrl === cover ? "steam" : "cheapshark",
        type: "game", posterUrl, confidence: 1
      });
    }
  } catch {
    // Game lookup is optional and should never block ranking.
  }
  const ranked = [...candidates.values()];
  const match = ranked.length === 1 && ranked[0].posterUrl ? candidateToMatch(ranked[0]) : null;
  return { input, hint, match, confidence: match?.confidence || 0, alternatives: ranked.slice(0, 5).map(candidateToAlternative) };
}

async function safeCollectCandidates(sourceKey, hint, sourceIndex, options, skipUrls) {
  try {
    const candidates = await collectCandidates(sourceKey, hint, sourceIndex, options);
    return candidates.filter((candidate) => candidate.posterUrl && !skipUrls.has(canonicalImageUrl(candidate.posterUrl)));
  } catch {
    // Individual source failures should not block the rest of the resolver.
    return [];
  }
}

function rankResolution(input, hint, rawCandidates, sourceKeys) {
  const candidates = rawCandidates.map((candidate) => scoreCandidate(hint, candidate, sourceKeys));
  const ranked = candidates
    .filter((candidate) => candidate.confidence >= REVIEW_ACCEPT_CONFIDENCE)
    .sort((a, b) => b.confidence - a.confidence || sourceKeys.indexOf(a.sourceKey) - sourceKeys.indexOf(b.sourceKey) || a.index - b.index);
  const top = ranked[0];
  const second = ranked[1];
  const gap = top ? top.confidence - (second?.confidence || 0) : 0;
  const hasExplicitHint = Boolean(hint.type || hint.year);
  const accepted = top && (
    (top.confidence >= AUTO_ACCEPT_CONFIDENCE && (hasExplicitHint || gap >= 0.03 || !second))
    || gap >= CLEAR_WIN_GAP
  );

  return {
    input,
    hint,
    match: accepted ? candidateToMatch(top) : null,
    confidence: accepted ? roundConfidence(top.confidence) : 0,
    alternatives: ranked.slice(0, 5).map(candidateToAlternative)
  };
}

function orderedSourceKeys(sourceOrder = DEFAULT_RESOLVER_ORDER) {
  const sourceMap = candidateSourceMap();
  const keys = Array.isArray(sourceOrder) ? sourceOrder : DEFAULT_RESOLVER_ORDER;
  return [...keys, ...DEFAULT_RESOLVER_ORDER]
    .filter((key, index, list) => sourceMap[key] && list.indexOf(key) === index);
}

function collectCandidates(sourceKey, hint, sourceIndex, options) {
  return candidateSourceMap()[sourceKey](hint, sourceIndex, options);
}

function candidateSourceMap() {
  return {
    tmdb: (hint, sourceIndex, options) => tmdbCandidates(hint, sourceIndex, options.tmdbCredential),
    anilist: aniListCandidates
  };
}

export function isLikelyWrongImage(name, image) {
  if (!image || image.status !== "loaded" || !image.source?.startsWith("Wikipedia:")) return false;
  if (image.match === "exact-title") return false;
  if (Number.isFinite(image.matchScore)) return image.matchScore < MIN_LEGACY_SOURCE_SCORE;

  const title = image.title || image.source.replace(/^Wikipedia:\s*/i, "");
  return scorePageTitle(name, title) < MIN_LEGACY_SOURCE_SCORE;
}

async function aniListCandidates(hint, sourceIndex) {
  const data = await fetchAniListJson({
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      query: ANILIST_QUERY,
      variables: { search: hint.title }
    })
  });
  return [
    ...(data.data?.anime?.media || []).map((item, index) => aniListCandidate(item, "anime", index, sourceIndex)),
    ...(data.data?.manga?.media || []).map((item, index) => aniListCandidate(item, "manga", index + 20, sourceIndex))
  ].filter(Boolean);
}

async function fetchAniListJson(options) {
  if (Date.now() < aniListBackoffUntil) {
    throw new Error("AniList is temporarily rate limited.");
  }

  const request = aniListQueue.then(async () => {
    const waitMs = Math.max(0, ANILIST_REQUEST_GAP_MS - (Date.now() - lastAniListRequestAt));
    if (waitMs) await delay(waitMs);
    lastAniListRequestAt = Date.now();
    try {
      return await fetchJson("https://graphql.anilist.co", options);
    } catch (error) {
      if (isRateLimitLikeError(error)) {
        aniListBackoffUntil = Date.now() + ANILIST_RATE_LIMIT_BACKOFF_MS;
      }
      throw error;
    }
  });
  aniListQueue = request.catch(() => {});
  return request;
}

function aniListCandidate(item, type, index, sourceIndex) {
  const posterUrl = item.coverImage?.large || item.coverImage?.medium || "";
  if (!posterUrl) return null;
  const title = bestDisplayTitle(item.title);
  return {
    id: String(item.id || title),
    provider: "anilist",
    providerLabel: type === "manga" ? "AniList Manga" : "AniList Anime",
    sourceKey: "anilist",
    sourceIndex,
    index,
    title,
    titles: [...titleValues(item.title), ...(item.synonyms || [])],
    type,
    year: numericYear(item.seasonYear),
    posterUrl,
    source: `${type === "manga" ? "AniList Manga" : "AniList Anime"}: ${title}`,
    match: "anilist-title",
    popularity: popularityFromNumber(item.popularity, 800000)
  };
}

async function tmdbCandidates(hint, sourceIndex, credential = "") {
  const auth = tmdbAuth(credential);
  if (!auth) return [];
  const params = new URLSearchParams({
    query: hint.title,
    include_adult: "false",
    language: "en-US",
    page: "1"
  });
  if (auth.apiKey) params.set("api_key", auth.apiKey);
  const data = await fetchJson(`https://api.themoviedb.org/3/search/multi?${params}`, auth.options);
  return (data.results || [])
    .filter((item) => item.media_type === "movie" || item.media_type === "tv")
    .slice(0, 10)
    .map((item, index) => tmdbCandidate(item, index, sourceIndex))
    .filter(Boolean);
}

function tmdbCandidate(item, index, sourceIndex) {
  if (!item.poster_path) return null;
  const type = item.media_type === "tv" ? "tv" : "movie";
  const title = type === "tv" ? item.name : item.title;
  const originalTitle = type === "tv" ? item.original_name : item.original_title;
  if (!title) return null;
  return {
    id: String(item.id || title),
    provider: "tmdb",
    providerLabel: "TMDB",
    sourceKey: "tmdb",
    sourceIndex,
    index,
    title,
    titles: [title, originalTitle].filter(Boolean),
    type,
    year: extractYear(type === "tv" ? item.first_air_date : item.release_date),
    posterUrl: tmdbPosterUrl(item.poster_path),
    source: `TMDB ${type === "tv" ? "TV" : "Movie"}: ${title}`,
    match: "tmdb-title",
    popularity: popularityFromNumber(item.popularity, 1000)
  };
}

function tmdbAuth(credential) {
  const value = String(credential || "").trim();
  if (!value) return null;
  if (value.startsWith("eyJ") || value.length > 40) {
    return {
      options: {
        headers: {
          Authorization: value.startsWith("Bearer ") ? value : `Bearer ${value}`
        }
      }
    };
  }
  return { apiKey: value, options: {} };
}

function tmdbPosterUrl(path) {
  const cleanPath = String(path || "").replace(/^\/+/, "");
  return cleanPath ? `https://image.tmdb.org/t/p/w780/${cleanPath}` : "";
}

async function fetchJson(url, options = {}) {
  const controller = new AbortController();
  const timeout = globalThis.setTimeout(() => controller.abort(), 9000);
  try {
    const response = await fetch(url, {
      ...options,
      headers: { Accept: "application/json", ...(options.headers || {}) },
      signal: controller.signal
    });
    if (!response.ok) {
      const error = new Error(`Request failed: ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return await response.json();
  } finally {
    globalThis.clearTimeout(timeout);
  }
}

export function scorePageTitle(name, title) {
  const query = simplifyText(parseMediaHint(name).title);
  const fullTitle = simplifyText(cleanPageTitle(title));
  const baseTitle = simplifyText(stripParenthetical(cleanPageTitle(title)));
  if (!query || !fullTitle) return 0;

  if (fullTitle === query || baseTitle === query) return 100;
  if (fullTitle.startsWith(`${query} `) || baseTitle.startsWith(`${query} `)) return 92;
  if (fullTitle.includes(` ${query} `) || fullTitle.endsWith(` ${query}`)) return 82;

  const queryTokens = tokenSet(query);
  const titleTokens = tokenSet(fullTitle);
  if (!queryTokens.length || !titleTokens.length) return 0;

  const overlap = queryTokens.filter((token) => titleTokens.includes(token)).length / queryTokens.length;
  if (overlap === 1) return queryTokens.length === 1 ? 72 : 70;
  if (overlap >= 0.67) return 58;
  return 0;
}

export function canonicalImageUrl(url) {
  try {
    const parsed = new URL(url);
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return String(url || "").split(/[?#]/)[0];
  }
}

function resolutionToImage(resolution) {
  const match = resolution.match;
  return {
    status: "loaded",
    url: match.posterUrl,
    source: `${providerLabel(match.provider, match.type)}: ${match.title}`,
    title: match.title,
    match: "entity-resolution",
    matchScore: Math.round(resolution.confidence * 100),
    confidence: resolution.confidence,
    entity: match,
    alternatives: resolution.alternatives
  };
}

function candidateToMatch(candidate) {
  return {
    id: candidate.id,
    provider: candidate.provider,
    title: candidate.title,
    type: candidate.type,
    year: candidate.year || undefined,
    posterUrl: candidate.posterUrl,
    confidence: roundConfidence(candidate.confidence)
  };
}

function candidateToAlternative(candidate) {
  return {
    id: candidate.id,
    provider: candidate.provider,
    title: candidate.title,
    type: candidate.type,
    year: candidate.year || undefined,
    confidence: roundConfidence(candidate.confidence)
  };
}

function scoreCandidate(hint, candidate, sourceKeys) {
  const titleScore = scoreTitleList(hint.title, candidate.titles) / 100;
  const aliasScore = scoreAliasList(hint.title, candidate.titles);
  const popularityScore = clamp01(candidate.popularity || 0);
  const yearScore = scoreYear(hint.year, candidate.year);
  const typeScore = scoreTypeLikelihood(hint, candidate);
  const exactBonus = hasExactTitle(hint.title, candidate.titles) ? 0.08 : 0;
  const sourcePenalty = Math.max(0, sourceKeys.indexOf(candidate.sourceKey)) * 0.006;
  const confidence = clamp01(
    0.5 * titleScore
    + 0.15 * aliasScore
    + 0.1 * popularityScore
    + 0.1 * yearScore
    + 0.15 * typeScore
    + exactBonus
    - sourcePenalty
  );

  return {
    ...candidate,
    titleScore,
    confidence
  };
}

function scoreAliasList(title, aliases) {
  const scores = aliases.filter(Boolean).map((alias) => scorePageTitle(title, alias) / 100);
  return Math.max(0, ...scores);
}

function scoreYear(inputYear, candidateYear) {
  if (!inputYear) return 0.5;
  if (!candidateYear) return 0.35;
  if (inputYear === candidateYear) return 1;
  if (Math.abs(inputYear - candidateYear) === 1) return 0.7;
  return 0;
}

function scoreTypeLikelihood(hint, candidate) {
  const type = normalizeMediaType(candidate.type);
  if (hint.type) {
    if (hint.type === type) return 1;
    if (hint.type === "anime" && type === "manga") return 0.75;
    return 0.18;
  }

  const inferred = inferTypePriors(hint.rawTitle || hint.title);
  if (type in inferred) return inferred[type];
  return 0.62;
}

function inferTypePriors(title) {
  const text = simplifyText(title);
  const priors = { movie: 0.72, tv: 0.72, anime: 0.72, manga: 0.58, unknown: 0.62 };
  if (/\b(anime|manga|ova|light novel|shonen|shoujo)\b/.test(text)) {
    return { movie: 0.35, tv: 0.45, anime: 0.98, manga: 0.88, unknown: 0.55 };
  }
  if (/\b(season|series|episode|show|sitcom|tv)\b/.test(text) || /\bs\d+\b/.test(text)) {
    return { movie: 0.42, tv: 0.98, anime: 0.72, manga: 0.42, unknown: 0.55 };
  }
  if (/\b(film|movie|cinema|director.s cut)\b/.test(text)) {
    return { movie: 0.98, tv: 0.42, anime: 0.56, manga: 0.32, unknown: 0.55 };
  }
  return priors;
}

function hasExactTitle(title, aliases) {
  const normalizedTitle = simplifyText(title);
  return aliases.some((alias) => {
    const normalizedAlias = simplifyText(stripParenthetical(alias));
    return normalizedAlias === normalizedTitle;
  });
}

export function parseMediaHint(input) {
  const original = String(input || "").trim();
  let title = original;
  let type = "";
  let year = extractYear(title);
  const prefix = title.match(/^\s*(anime|manga|movie|film|tv|show|series)\s*[:|-]\s*(.+)$/i);
  if (prefix) {
    type = normalizeMediaType(prefix[1]);
    title = prefix[2].trim();
    year = extractYear(title);
  }

  const bracketPrefix = title.match(/^\s*\[(anime|manga|movie|film|tv|show|series)\]\s*(.+)$/i);
  if (bracketPrefix) {
    type = normalizeMediaType(bracketPrefix[1]);
    title = bracketPrefix[2].trim();
    year = extractYear(title);
  }

  const parts = title.split("|").map((part) => part.trim()).filter(Boolean);
  if (parts.length > 1) {
    title = parts[0];
    for (const part of parts.slice(1)) {
      const partType = normalizeMediaType(part);
      if (partType) type = partType;
      const partYear = extractYear(part);
      if (partYear) year = partYear;
    }
  }

  return {
    title: stripYear(title).trim() || original,
    rawTitle: original,
    type,
    year
  };
}

function normalizeMediaType(type) {
  const value = simplifyText(type);
  if (value === "anime") return "anime";
  if (value === "manga") return "manga";
  if (value === "movie" || value === "film" || value === "feature movie") return "movie";
  if (value === "tv" || value === "show" || value === "series" || value === "tv show" || value === "television") return "tv";
  return "";
}

function providerLabel(provider, type) {
  if (provider === "steam") return "Steam";
  if (provider === "cheapshark") return "CheapShark";
  if (provider === "tmdb") return type === "tv" ? "TMDB TV" : "TMDB Movie";
  if (provider === "anilist") return type === "manga" ? "AniList Manga" : "AniList Anime";
  return provider;
}

function popularityFromNumber(value, ceiling) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return clamp01(Math.log1p(number) / Math.log1p(ceiling));
}

function extractYear(value) {
  const match = String(value || "").match(/\b(19\d{2}|20\d{2})\b/);
  return match ? Number(match[1]) : 0;
}

function numericYear(value) {
  const year = Number(value);
  return Number.isInteger(year) && year >= 1900 && year <= 2100 ? year : 0;
}

function stripYear(title) {
  return String(title || "")
    .replace(/\s*\((?:19\d{2}|20\d{2})\)\s*$/g, "")
    .replace(/\s*\[(?:19\d{2}|20\d{2})\]\s*$/g, "");
}

function roundConfidence(value) {
  return Math.round(clamp01(value) * 1000) / 1000;
}

function clamp01(value) {
  return Math.max(0, Math.min(1, Number(value) || 0));
}

function isRateLimitLikeError(error) {
  return error?.status === 429 || error?.name === "AbortError";
}

function delay(ms) {
  return new Promise((resolve) => globalThis.setTimeout(resolve, ms));
}

function scoreTitleList(name, titles) {
  return Math.max(0, ...titles.filter(Boolean).map((title) => scorePageTitle(name, title)));
}

function titleValues(title) {
  if (!title) return [];
  if (typeof title === "string") return [title];
  return [title.english, title.romaji, title.native].filter(Boolean);
}

function bestDisplayTitle(title) {
  return titleValues(title)[0] || "Untitled";
}

function stripParenthetical(text) {
  return String(text || "").replace(/\s*\([^)]*\)/g, " ");
}

function cleanPageTitle(title) {
  return String(title || "")
    .replace(/^File:/i, "")
    .replace(/\.(?:avif|gif|jpe?g|png|svg|webp)$/i, "")
    .replace(/_/g, " ");
}

function simplifyText(text) {
  return String(text || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function tokenSet(text) {
  return [...new Set(text.split(" ").filter(Boolean))];
}
