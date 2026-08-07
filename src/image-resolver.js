const THUMB_SIZE = 1280;
const MIN_SEARCH_SCORE = 52;
const MIN_CATALOG_SCORE = 70;
const MIN_LEGACY_SOURCE_SCORE = 45;
const AUTO_ACCEPT_CONFIDENCE = 0.9;
const REVIEW_ACCEPT_CONFIDENCE = 0.7;
const CLEAR_WIN_GAP = 0.12;
export const DEFAULT_RESOLVER_ORDER = [
  "tvmaze",
  "anilist",
  "wikidata",
  "commons",
  "apple",
  "wikipediaExact",
  "wikipediaSearch"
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

export async function findImage(name, options = {}) {
  const skipUrls = new Set((options.skipUrls || []).map(canonicalImageUrl));
  const resolution = await resolveImage(name, { ...options, skipUrls });
  return resolution.match ? resolutionToImage(resolution) : null;
}

export async function resolveImage(name, options = {}) {
  const hint = parseMediaHint(name);
  const sourceKeys = orderedSourceKeys(options.sourceOrder);
  const skipUrls = options.skipUrls instanceof Set
    ? options.skipUrls
    : new Set((options.skipUrls || []).map(canonicalImageUrl));
  const collected = await Promise.all(sourceKeys.map(async (sourceKey, sourceIndex) => {
    try {
      const candidates = await collectCandidates(sourceKey, hint, sourceIndex);
      return candidates.filter((candidate) => candidate.posterUrl && !skipUrls.has(canonicalImageUrl(candidate.posterUrl)));
    } catch {
      // Individual source failures should not block the rest of the resolver.
      return [];
    }
  }));
  const candidates = collected.flat().map((candidate) => scoreCandidate(hint, candidate, sourceKeys));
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
    input: name,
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

function collectCandidates(sourceKey, hint, sourceIndex) {
  return candidateSourceMap()[sourceKey](hint, sourceIndex);
}

function candidateSourceMap() {
  return {
    tvmaze: tvMazeCandidates,
    anilist: aniListCandidates,
    wikidata: wikidataCandidates,
    commons: commonsCandidates,
    apple: appleCatalogCandidates,
    wikipediaExact: wikipediaExactCandidates,
    wikipediaSearch: wikipediaSearchCandidates
  };
}

export function isLikelyWrongImage(name, image) {
  if (!image || image.status !== "loaded" || !image.source?.startsWith("Wikipedia:")) return false;
  if (image.match === "exact-title") return false;
  if (Number.isFinite(image.matchScore)) return image.matchScore < MIN_LEGACY_SOURCE_SCORE;

  const title = image.title || image.source.replace(/^Wikipedia:\s*/i, "");
  return scorePageTitle(name, title) < MIN_LEGACY_SOURCE_SCORE;
}

async function wikipediaExactCandidates(hint, sourceIndex) {
  const params = new URLSearchParams({
    action: "query",
    format: "json",
    origin: "*",
    titles: hint.title,
    redirects: "1",
    prop: "pageimages|pageprops",
    piprop: "thumbnail|name",
    pithumbsize: String(THUMB_SIZE),
    pilicense: "any",
    ppprop: "disambiguation"
  });
  const data = await fetchJson(`https://en.wikipedia.org/w/api.php?${params}`);
  return imagePages(data)
    .filter((candidate) => !isDisambiguation(candidate))
    .slice(0, 5)
    .map((page, index) => pageToCandidate(page, {
      provider: "wikipedia",
      providerLabel: "Wikipedia",
      sourceKey: "wikipediaExact",
      sourceIndex,
      index,
      match: "exact-title",
      popularity: 0.25
    }));
}

async function wikipediaSearchData(hint) {
  const params = new URLSearchParams({
    action: "query",
    format: "json",
    origin: "*",
    generator: "search",
    gsrsearch: mediaWikiSearchTerm(hint.title),
    gsrlimit: "8",
    prop: "pageimages|pageprops",
    piprop: "thumbnail|name",
    pithumbsize: String(THUMB_SIZE),
    pilicense: "any",
    ppprop: "disambiguation",
    redirects: "1"
  });
  return fetchJson(`https://en.wikipedia.org/w/api.php?${params}`);
}

async function wikipediaSearchCandidates(hint, sourceIndex) {
  const data = await wikipediaSearchData(hint);
  return imagePages(data)
    .filter((candidate) => !isDisambiguation(candidate))
    .slice(0, 8)
    .map((page, index) => pageToCandidate(page, {
      provider: "wikipedia",
      providerLabel: "Wikipedia",
      sourceKey: "wikipediaSearch",
      sourceIndex,
      index: Number.isFinite(page.index) ? page.index : index + 20,
      match: "search-title",
      popularity: Math.max(0, 0.6 - (Number.isFinite(page.index) ? page.index : index) * 0.06)
    }));
}

async function commonsSearchData(hint) {
  const params = new URLSearchParams({
    action: "query",
    format: "json",
    origin: "*",
    generator: "search",
    gsrsearch: mediaWikiSearchTerm(hint.title),
    gsrnamespace: "6",
    gsrlimit: "8",
    prop: "imageinfo",
    iiprop: "url",
    iiurlwidth: String(THUMB_SIZE)
  });
  return fetchJson(`https://commons.wikimedia.org/w/api.php?${params}`);
}

async function commonsCandidates(hint, sourceIndex) {
  const data = await commonsSearchData(hint);
  return imagePages(data).slice(0, 8).map((page, index) => pageToCandidate(page, {
    provider: "commons",
    providerLabel: "Wikimedia Commons",
    sourceKey: "commons",
    sourceIndex,
    index: Number.isFinite(page.index) ? page.index : index + 10,
    match: "commons-title",
    popularity: Math.max(0, 0.4 - (Number.isFinite(page.index) ? page.index : index) * 0.04)
  }));
}

async function wikidataCandidates(hint, sourceIndex) {
  const searchParams = new URLSearchParams({
    action: "wbsearchentities",
    format: "json",
    origin: "*",
    language: "en",
    uselang: "en",
    search: hint.title,
    limit: "6"
  });
  const searchData = await fetchJson(`https://www.wikidata.org/w/api.php?${searchParams}`);
  const candidates = await Promise.all((searchData.search || []).map(async (item, index) => {
    if (!item?.id) return null;
    const mediaFile = await firstWikidataMediaClaim(item.id);
    if (!mediaFile) return null;
    return {
      id: item.id,
      provider: "wikidata",
      providerLabel: "Wikidata",
      sourceKey: "wikidata",
      sourceIndex,
      index,
      title: item.label || hint.title,
      titles: [item.label, ...(item.aliases || [])],
      type: "unknown",
      year: extractYear(item.description),
      posterUrl: commonsFileUrl(mediaFile),
      source: `Wikidata: ${item.label || hint.title}`,
      match: "wikidata-claim",
      popularity: Math.max(0, 0.55 - index * 0.08)
    };
  }));
  return candidates.filter(Boolean);
}

async function aniListCandidates(hint, sourceIndex) {
  const data = await fetchJson("https://graphql.anilist.co", {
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

async function tvMazeCandidates(hint, sourceIndex) {
  const params = new URLSearchParams({ q: hint.title });
  const data = await fetchJson(`https://api.tvmaze.com/search/shows?${params}`);
  return (Array.isArray(data) ? data : [])
    .map((candidate, index) => {
      const show = candidate.show || {};
      const posterUrl = show.image?.original || show.image?.medium || "";
      if (!posterUrl || !show.name) return null;
      return {
        id: String(show.id || show.name),
        provider: "tvmaze",
        providerLabel: "TVMaze",
        sourceKey: "tvmaze",
        sourceIndex,
        index,
        title: show.name,
        titles: [show.name],
        type: "tv",
        year: extractYear(show.premiered),
        posterUrl,
        source: `TVMaze: ${show.name}`,
        match: "tvmaze-title",
        popularity: popularityFromNumber(candidate.score, 20)
      };
    })
    .filter(Boolean);
}

async function appleCatalogCandidates(hint, sourceIndex) {
  const params = new URLSearchParams({
    term: hint.title,
    media: "all",
    limit: "12"
  });
  const data = await fetchJson(`https://itunes.apple.com/search?${params}`);
  return (data.results || [])
    .map((item, index) => appleCandidate(hint.title, item, index))
    .filter(Boolean)
    .map((candidate) => {
      const rawUrl = candidate.item?.artworkUrl100 || candidate.item?.artworkUrl60 || candidate.item?.artworkUrl30 || "";
      if (!rawUrl) return null;
      return {
        id: String(candidate.item.trackId || candidate.item.collectionId || candidate.title),
        provider: "apple",
        providerLabel: "Apple Catalog",
        sourceKey: "apple",
        sourceIndex,
        index: candidate.index,
        title: candidate.title,
        titles: candidate.titles,
        type: appleMediaType(candidate.item),
        year: extractYear(candidate.item.releaseDate),
        posterUrl: normalizeAppleArtworkUrl(rawUrl),
        source: `Apple Catalog: ${candidate.title}`,
        match: "apple-catalog-title",
        popularity: 0.45
      };
    })
    .filter(Boolean);
}

async function firstWikidataMediaClaim(entityId) {
  const properties = ["P18", "P154"];
  for (const property of properties) {
    const params = new URLSearchParams({
      action: "wbgetclaims",
      format: "json",
      origin: "*",
      entity: entityId,
      property
    });
    const data = await fetchJson(`https://www.wikidata.org/w/api.php?${params}`);
    const file = data.claims?.[property]?.find((claim) => claim.mainsnak?.datavalue?.value)?.mainsnak?.datavalue?.value;
    if (file) return file;
  }
  return "";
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
    if (!response.ok) throw new Error(`Request failed: ${response.status}`);
    return await response.json();
  } finally {
    globalThis.clearTimeout(timeout);
  }
}

export function pickBestImagePage(data, name, minScore = MIN_SEARCH_SCORE) {
  const candidates = imagePages(data)
    .filter((page) => !isDisambiguation(page))
    .map((page) => ({
      page,
      score: scorePageTitle(name, page.title),
      index: Number.isFinite(page.index) ? page.index : 999
    }))
    .filter((candidate) => candidate.score >= minScore)
    .sort((a, b) => b.score - a.score || a.index - b.index);

  return candidates[0]?.page || null;
}

export function pickBestTitledCandidate(candidates, name, minScore = MIN_CATALOG_SCORE) {
  return candidates
    .map((candidate) => ({
      ...candidate,
      score: candidate.score ?? scoreTitleList(name, candidate.titles),
      index: Number.isFinite(candidate.index) ? candidate.index : 999
    }))
    .filter((candidate) => candidate.score >= minScore)
    .sort((a, b) => b.score - a.score || a.index - b.index)[0] || null;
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

export function normalizeAppleArtworkUrl(url) {
  return String(url || "").replace(/\/\d+x\d+bb\.(jpg|jpeg|png|webp)$/i, `/${THUMB_SIZE}x${THUMB_SIZE}bb.$1`);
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

export function scoreAppleCatalogItem(name, item) {
  return appleScore(name, item, appleTitles(item));
}

function imagePages(data) {
  return Object.values(data?.query?.pages || {})
    .filter((page) => page?.thumbnail?.source || page?.imageinfo?.[0]?.thumburl || page?.imageinfo?.[0]?.url)
    .sort((a, b) => {
      const aIndex = Number.isFinite(a.index) ? a.index : 999;
      const bIndex = Number.isFinite(b.index) ? b.index : 999;
      return aIndex - bIndex;
    });
}

function pageToCandidate(page, options) {
  const imageInfo = page.imageinfo?.[0];
  const title = cleanPageTitle(page.title);
  return {
    id: String(page.pageid || page.title),
    provider: options.provider,
    providerLabel: options.providerLabel,
    sourceKey: options.sourceKey,
    sourceIndex: options.sourceIndex,
    index: options.index,
    title,
    titles: [title],
    type: "unknown",
    year: extractYear(page.title),
    posterUrl: page.thumbnail?.source || imageInfo?.thumburl || imageInfo?.url || "",
    source: options.providerLabel === "Wikipedia" ? `Wikipedia: ${page.title}` : options.providerLabel,
    match: options.match,
    popularity: options.popularity || 0
  };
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

function appleMediaType(item) {
  if (item.kind === "feature-movie") return "movie";
  if (item.kind === "tv-episode" || item.kind === "tv-season" || item.wrapperType === "collection") return "tv";
  return "unknown";
}

function providerLabel(provider, type) {
  if (provider === "anilist") return type === "manga" ? "AniList Manga" : "AniList Anime";
  if (provider === "tvmaze") return "TVMaze";
  if (provider === "wikidata") return "Wikidata";
  if (provider === "commons") return "Wikimedia Commons";
  if (provider === "apple") return "Apple Catalog";
  if (provider === "wikipedia") return "Wikipedia";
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

function appleCandidate(name, item, index) {
  const title = item.trackName || item.collectionName || item.artistName;
  const titles = appleTitles(item);
  if (!title || !titles.length) return null;

  return {
    item,
    title,
    titles,
    score: appleScore(name, item, titles),
    index: index + appleMediaPenalty(item)
  };
}

function appleTitles(item) {
  return [item.trackName, item.collectionName, item.trackCensoredName, item.collectionCensoredName].filter(Boolean);
}

function appleScore(name, item, titles) {
  const score = scoreTitleList(name, titles);

  if (item.kind === "tv-episode") {
    const collectionScore = scorePageTitle(name, item.collectionName || "");
    return collectionScore >= MIN_CATALOG_SCORE ? Math.max(score, collectionScore) : Math.min(score, 50);
  }

  return score;
}

function appleMediaPenalty(item) {
  if (item.kind === "feature-movie") return 0;
  if (item.wrapperType === "collection" || item.kind === "tv-season") return 3;
  if (item.wrapperType === "audiobook" || item.kind === "ebook") return 6;
  if (item.kind === "song" || item.wrapperType === "track") return 12;
  return 8;
}

function commonsFileUrl(filename) {
  return `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(filename)}?width=${THUMB_SIZE}`;
}

function isDisambiguation(page) {
  return Object.prototype.hasOwnProperty.call(page.pageprops || {}, "disambiguation");
}

function mediaWikiSearchTerm(name) {
  const clean = String(name || "").replace(/[“”"]/g, " ").replace(/\s+/g, " ").trim();
  return clean.includes(" ") ? `"${clean}"` : clean;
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
