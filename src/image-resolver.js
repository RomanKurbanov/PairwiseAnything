const THUMB_SIZE = 1280;
const MIN_SEARCH_SCORE = 52;
const MIN_CATALOG_SCORE = 70;
const MIN_APPLE_SCORE = 100;
const MIN_LEGACY_SOURCE_SCORE = 45;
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
        title { romaji english native }
        coverImage { large medium }
      }
    }
    manga: Page(perPage: 5) {
      media(search: $search, type: MANGA) {
        title { romaji english native }
        coverImage { large medium }
      }
    }
  }
`;

export async function findImage(name, options = {}) {
  const skipUrls = new Set((options.skipUrls || []).map(canonicalImageUrl));
  const resolvers = orderedResolvers(options.sourceOrder);

  for (const resolver of resolvers) {
    try {
      const image = await resolver(name);
      if (image?.url && skipUrls.has(canonicalImageUrl(image.url))) continue;
      if (image?.url) return image;
    } catch {
      // Individual source failures should not block the rest of the resolver chain.
    }
  }

  return null;
}

function orderedResolvers(sourceOrder = DEFAULT_RESOLVER_ORDER) {
  const resolverMap = {
    tvmaze: findTvMazeImage,
    anilist: findAniListImage,
    wikidata: findWikidataImage,
    commons: findCommonsImage,
    apple: findAppleCatalogImage,
    wikipediaExact: findWikipediaExactImage,
    wikipediaSearch: findWikipediaSearchImage
  };
  const keys = Array.isArray(sourceOrder) ? sourceOrder : DEFAULT_RESOLVER_ORDER;
  const normalized = [...keys, ...DEFAULT_RESOLVER_ORDER]
    .filter((key, index, list) => resolverMap[key] && list.indexOf(key) === index);
  return normalized.map((key) => resolverMap[key]);
}

export function isLikelyWrongImage(name, image) {
  if (!image || image.status !== "loaded" || !image.source?.startsWith("Wikipedia:")) return false;
  if (image.match === "exact-title") return false;
  if (Number.isFinite(image.matchScore)) return image.matchScore < MIN_LEGACY_SOURCE_SCORE;

  const title = image.title || image.source.replace(/^Wikipedia:\s*/i, "");
  return scorePageTitle(name, title) < MIN_LEGACY_SOURCE_SCORE;
}

async function findWikipediaExactImage(name) {
  const params = new URLSearchParams({
    action: "query",
    format: "json",
    origin: "*",
    titles: name,
    redirects: "1",
    prop: "pageimages|pageprops",
    piprop: "thumbnail|name",
    pithumbsize: String(THUMB_SIZE),
    pilicense: "any",
    ppprop: "disambiguation"
  });
  const data = await fetchJson(`https://en.wikipedia.org/w/api.php?${params}`);
  const page = imagePages(data).find((candidate) => !isDisambiguation(candidate));
  return page ? pageToImage(page, "Wikipedia", "exact-title") : null;
}

async function findWikipediaSearchImage(name) {
  const params = new URLSearchParams({
    action: "query",
    format: "json",
    origin: "*",
    generator: "search",
    gsrsearch: mediaWikiSearchTerm(name),
    gsrlimit: "8",
    prop: "pageimages|pageprops",
    piprop: "thumbnail|name",
    pithumbsize: String(THUMB_SIZE),
    pilicense: "any",
    ppprop: "disambiguation",
    redirects: "1"
  });
  const data = await fetchJson(`https://en.wikipedia.org/w/api.php?${params}`);
  const page = pickBestImagePage(data, name, MIN_SEARCH_SCORE);
  return page ? pageToImage(page, "Wikipedia", "search-title", scorePageTitle(name, page.title)) : null;
}

async function findCommonsImage(name) {
  const params = new URLSearchParams({
    action: "query",
    format: "json",
    origin: "*",
    generator: "search",
    gsrsearch: mediaWikiSearchTerm(name),
    gsrnamespace: "6",
    gsrlimit: "8",
    prop: "imageinfo",
    iiprop: "url",
    iiurlwidth: String(THUMB_SIZE)
  });
  const data = await fetchJson(`https://commons.wikimedia.org/w/api.php?${params}`);
  const page = pickBestImagePage(data, name, MIN_SEARCH_SCORE);
  return page ? pageToImage(page, "Wikimedia Commons", "commons-title", scorePageTitle(name, page.title)) : null;
}

async function findWikidataImage(name) {
  const searchParams = new URLSearchParams({
    action: "wbsearchentities",
    format: "json",
    origin: "*",
    language: "en",
    uselang: "en",
    search: name,
    limit: "6"
  });
  const searchData = await fetchJson(`https://www.wikidata.org/w/api.php?${searchParams}`);
  const entity = pickBestTitledCandidate(
    (searchData.search || []).map((candidate, index) => ({
      item: candidate,
      titles: [candidate.label, ...(candidate.aliases || [])],
      index
    })),
    name,
    MIN_CATALOG_SCORE
  );
  if (!entity?.item?.id) return null;

  const mediaFile = await firstWikidataMediaClaim(entity.item.id);
  if (!mediaFile) return null;

  return {
    status: "loaded",
    url: commonsFileUrl(mediaFile),
    source: `Wikidata: ${entity.item.label || name}`,
    title: entity.item.label || name,
    match: "wikidata-claim",
    matchScore: entity.score
  };
}

async function findAniListImage(name) {
  const data = await fetchJson("https://graphql.anilist.co", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      query: ANILIST_QUERY,
      variables: { search: name }
    })
  });
  const candidates = [
    ...(data.data?.anime?.media || []).map((item, index) => ({ item, index, mediaType: "Anime" })),
    ...(data.data?.manga?.media || []).map((item, index) => ({ item, index: index + 20, mediaType: "Manga" }))
  ].map((candidate) => ({
    ...candidate,
    titles: titleValues(candidate.item.title)
  }));
  const candidate = pickBestTitledCandidate(candidates, name, MIN_CATALOG_SCORE);
  const url = candidate?.item?.coverImage?.large || candidate?.item?.coverImage?.medium;
  if (!candidate || !url) return null;

  return {
    status: "loaded",
    url,
    source: `AniList ${candidate.mediaType}: ${bestDisplayTitle(candidate.item.title)}`,
    title: bestDisplayTitle(candidate.item.title),
    match: "anilist-title",
    matchScore: candidate.score
  };
}

async function findTvMazeImage(name) {
  const params = new URLSearchParams({ q: name });
  const data = await fetchJson(`https://api.tvmaze.com/search/shows?${params}`);
  const candidates = (Array.isArray(data) ? data : []).map((candidate, index) => ({
    item: candidate.show,
    titles: [candidate.show?.name],
    index
  }));
  const candidate = pickBestTitledCandidate(candidates, name, MIN_CATALOG_SCORE);
  const url = candidate?.item?.image?.medium || candidate?.item?.image?.original;
  if (!candidate || !url) return null;

  return {
    status: "loaded",
    url,
    source: `TVMaze: ${candidate.item.name}`,
    title: candidate.item.name,
    match: "tvmaze-title",
    matchScore: candidate.score
  };
}

async function findAppleCatalogImage(name) {
  const params = new URLSearchParams({
    term: name,
    media: "all",
    limit: "12"
  });
  const data = await fetchJson(`https://itunes.apple.com/search?${params}`);
  const candidates = (data.results || [])
    .map((item, index) => appleCandidate(name, item, index))
    .filter(Boolean);
  const candidate = pickBestTitledCandidate(candidates, name, MIN_APPLE_SCORE);
  const rawUrl = candidate?.item?.artworkUrl100 || candidate?.item?.artworkUrl60 || candidate?.item?.artworkUrl30;
  if (!candidate || !rawUrl) return null;

  return {
    status: "loaded",
    url: normalizeAppleArtworkUrl(rawUrl),
    source: `Apple Catalog: ${candidate.title}`,
    title: candidate.title,
    match: "apple-catalog-title",
    matchScore: candidate.score
  };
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
  const query = simplifyText(name);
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

function pageToImage(page, source, match, matchScore = 100) {
  const imageInfo = page.imageinfo?.[0];
  return {
    status: "loaded",
    url: page.thumbnail?.source || imageInfo?.thumburl || imageInfo?.url || "",
    source: source === "Wikipedia" ? `Wikipedia: ${page.title}` : source,
    title: page.title,
    match,
    matchScore
  };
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
