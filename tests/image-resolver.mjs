import assert from "node:assert/strict";
import {
  canonicalImageUrl,
  findImage,
  isLikelyWrongImage,
  normalizeAppleArtworkUrl,
  parseMediaHint,
  pickBestImagePage,
  pickBestTitledCandidate,
  resolveImage,
  scoreAppleCatalogItem,
  scorePageTitle
} from "../src/image-resolver.js";

const originalFetch = globalThis.fetch;

const spiritedSearchData = {
  query: {
    pages: {
      20312: {
        pageid: 20312,
        title: "Hayao Miyazaki",
        index: 5,
        thumbnail: { source: "https://example.test/hayao.jpg" }
      },
      70091: {
        pageid: 70091,
        title: "Spirited Away",
        index: 1,
        thumbnail: { source: "https://example.test/spirited-away.png" }
      }
    }
  }
};

assert.equal(pickBestImagePage(spiritedSearchData, "Spirited Away").title, "Spirited Away");
assert.equal(scorePageTitle("Spirited Away", "Hayao Miyazaki"), 0);
assert.equal(scorePageTitle("Arrival", "Arrival (film)"), 100);
assert.ok(scorePageTitle("Madoka Magica", "Puella Magi Madoka Magica") >= 70);
assert.equal(
  isLikelyWrongImage("Spirited Away", {
    status: "loaded",
    source: "Wikipedia: Hayao Miyazaki"
  }),
  true
);
assert.equal(
  isLikelyWrongImage("Spirited Away", {
    status: "loaded",
    source: "Wikipedia: Spirited Away"
  }),
  false
);

const tvCandidates = [
  { item: { name: "The Wine Show" }, titles: ["The Wine Show"], index: 2 },
  { item: { name: "The Wire" }, titles: ["The Wire"], index: 1 }
];
assert.equal(pickBestTitledCandidate(tvCandidates, "The Wire").item.name, "The Wire");

const anilistCandidates = [
  {
    item: { title: { romaji: "the nightmare of fabrication", english: "Serial Experiments Lain: The Nightmare of Fabrication" } },
    titles: ["the nightmare of fabrication", "Serial Experiments Lain: The Nightmare of Fabrication"],
    index: 2
  },
  {
    item: { title: { romaji: "serial experiments lain", english: "Serial Experiments Lain" } },
    titles: ["serial experiments lain", "Serial Experiments Lain"],
    index: 1
  }
];
assert.equal(pickBestTitledCandidate(anilistCandidates, "Serial Experiments Lain").index, 1);

assert.ok(
  scoreAppleCatalogItem("Arrival", {
    kind: "feature-movie",
    trackName: "Arrival",
    collectionName: "Arrival"
  }) >= 70
);
assert.equal(
  scoreAppleCatalogItem("Arrival", {
    kind: "feature-movie",
    trackName: "Arrival",
    collectionName: "Arrival"
  }),
  100
);
assert.ok(
  scoreAppleCatalogItem("Solarpunk", {
    wrapperType: "audiobook",
    collectionName: "Solarpunk: Come ho imparato ad amare il futuro"
  }) < 100
);
assert.ok(
  scoreAppleCatalogItem("Spirited Away", {
    kind: "tv-episode",
    trackName: "Spirited Away",
    collectionName: "The Wild Thornberrys, Vol. 8"
  }) < 70
);
assert.ok(
  scoreAppleCatalogItem("The Wire", {
    kind: "tv-episode",
    trackName: "Pilot",
    collectionName: "The Wire, Season 1"
  }) >= 70
);
assert.equal(
  normalizeAppleArtworkUrl("https://is1-ssl.mzstatic.com/image/thumb/example/100x100bb.jpg"),
  "https://is1-ssl.mzstatic.com/image/thumb/example/1280x1280bb.jpg"
);
assert.equal(
  canonicalImageUrl("https://example.test/image.jpg?utm_source=test#fragment"),
  "https://example.test/image.jpg"
);
assert.deepEqual(parseMediaHint("anime: Monster (2004)"), {
  title: "Monster",
  rawTitle: "anime: Monster (2004)",
  type: "anime",
  year: 2004
});

globalThis.fetch = async (url, options = {}) => {
  const text = String(url);
  if (text.includes("api.tvmaze.com")) {
    return jsonResponse([
      {
        show: {
          name: "Shared Title",
          image: { medium: "https://example.test/tvmaze-shared-title.jpg" }
        }
      }
    ]);
  }
  if (text.includes("graphql.anilist.co") && options.method === "POST") {
    return jsonResponse({
      data: {
        anime: {
          media: [
            {
              id: 199,
              seasonYear: 2001,
              popularity: 300000,
              title: { romaji: "Shared Title", english: "Shared Title", native: "Shared Title" },
              synonyms: [],
              coverImage: { large: "https://example.test/anilist-shared-title.jpg" }
            }
          ]
        },
        manga: { media: [] }
      }
    });
  }
  throw new Error(`Unexpected URL before TVMaze match in resolver order test: ${text}`);
};

const preferredTvSource = await findImage("tv: Shared Title");
assert.match(preferredTvSource.source, /^TVMaze:/);
assert.equal(preferredTvSource.url, "https://example.test/tvmaze-shared-title.jpg");
assert.equal(preferredTvSource.entity.provider, "tvmaze");
assert.ok(preferredTvSource.confidence >= 0.9);
const preferredAnimeSource = await findImage("anime: Shared Title", {
  sourceOrder: ["anilist", "tvmaze", "wikidata", "commons", "apple", "wikipediaExact", "wikipediaSearch"]
});
assert.match(preferredAnimeSource.source, /^AniList Anime:/);
assert.equal(preferredAnimeSource.url, "https://example.test/anilist-shared-title.jpg");

globalThis.fetch = async (url, options = {}) => {
  const text = String(url);
  if (text.includes("api.tvmaze.com")) return jsonResponse([]);
  if (text.includes("itunes.apple.com")) return jsonResponse({ results: [] });
  if (text.includes("graphql.anilist.co") && options.method === "POST") {
    return jsonResponse({
      data: {
        anime: {
          media: [
            {
              id: 431,
              seasonYear: 2001,
              popularity: 650000,
              title: { romaji: "Spirited Away", english: "Spirited Away", native: "千と千尋の神隠し" },
              synonyms: [],
              coverImage: { large: "https://example.test/anilist-spirited-away.jpg" }
            }
          ]
        },
        manga: { media: [] }
      }
    });
  }
  if (text.includes("en.wikipedia.org")) {
    return jsonResponse({
      query: {
        pages: {
          70091: {
            title: "Spirited Away",
            thumbnail: { source: "https://example.test/wikipedia-spirited-away.jpg" }
          }
        }
      }
    });
  }
  throw new Error(`Unexpected URL before AniList fallback match in resolver order test: ${text}`);
};

const preferredSpecificSource = await findImage("Spirited Away");
assert.match(preferredSpecificSource.source, /^AniList Anime:/);
assert.equal(preferredSpecificSource.url, "https://example.test/anilist-spirited-away.jpg");
globalThis.fetch = originalFetch;

globalThis.fetch = async (url, options = {}) => {
  const text = String(url);
  if (text.includes("api.tvmaze.com")) {
    return jsonResponse([
      {
        score: 18,
        show: {
          id: 7,
          name: "Monster",
          premiered: "2022-01-01",
          image: { original: "https://example.test/tv-monster.jpg" }
        }
      }
    ]);
  }
  if (text.includes("graphql.anilist.co") && options.method === "POST") {
    return jsonResponse({
      data: {
        anime: {
          media: [
            {
              id: 19,
              seasonYear: 2004,
              popularity: 420000,
              title: { romaji: "Monster", english: "Monster", native: "MONSTER" },
              synonyms: ["Naoki Urasawa's Monster"],
              coverImage: { large: "https://example.test/anime-monster.jpg" }
            }
          ]
        },
        manga: { media: [] }
      }
    });
  }
  throw new Error(`Unexpected URL in hinted entity resolution test: ${text}`);
};

const hintedResolution = await resolveImage("anime: Monster (2004)");
assert.equal(hintedResolution.match.provider, "anilist");
assert.equal(hintedResolution.match.type, "anime");
assert.equal(hintedResolution.match.year, 2004);
assert.equal(hintedResolution.match.posterUrl, "https://example.test/anime-monster.jpg");
assert.ok(hintedResolution.confidence >= 0.9);
assert.ok(hintedResolution.alternatives.length >= 2);
globalThis.fetch = originalFetch;

globalThis.fetch = async (url, options = {}) => {
  const text = String(url);
  if (text.includes("api.tvmaze.com")) {
    return jsonResponse([
      {
        score: 18,
        show: {
          id: 100,
          name: "Death Note",
          premiered: "2015-01-01",
          image: { original: "https://example.test/tv-death-note.jpg" }
        }
      }
    ]);
  }
  if (text.includes("graphql.anilist.co") && options.method === "POST") {
    return jsonResponse({
      data: {
        anime: {
          media: [
            {
              id: 1535,
              seasonYear: 2006,
              popularity: 750000,
              title: { romaji: "Death Note", english: "Death Note", native: "DEATH NOTE" },
              synonyms: [],
              coverImage: { large: "https://example.test/anime-death-note.jpg" }
            }
          ]
        },
        manga: { media: [] }
      }
    });
  }
  throw new Error(`Unexpected URL in ambiguous entity resolution test: ${text}`);
};

const ambiguousResolution = await resolveImage("Death Note", {
  sourceOrder: ["tvmaze", "anilist", "wikidata", "commons", "apple", "wikipediaExact", "wikipediaSearch"]
});
assert.equal(ambiguousResolution.match, null);
assert.equal(ambiguousResolution.confidence, 0);
assert.equal(ambiguousResolution.alternatives.length, 2);
globalThis.fetch = originalFetch;

const brokenSolarpunkUrl = "https://upload.wikimedia.org/wikipedia/commons/thumb/8/86/Earthship_Community_home_2_-_panoramio.jpg/960px-Earthship_Community_home_2_-_panoramio.jpg?utm_source=en.wikipedia.org";
const fallbackSolarpunkUrl = "https://upload.wikimedia.org/wikipedia/commons/thumb/9/9f/Solarpunk_Workshop.png/960px-Solarpunk_Workshop.png?utm_source=commons.wikimedia.org";

globalThis.fetch = async (url, options = {}) => {
  const text = String(url);
  if (text.includes("en.wikipedia.org") && text.includes("titles=Solarpunk")) {
    return jsonResponse({
      query: {
        pages: {
          60694464: {
            title: "Solarpunk",
            thumbnail: { source: brokenSolarpunkUrl }
          }
        }
      }
    });
  }
  if (text.includes("en.wikipedia.org") && text.includes("generator=search")) {
    return jsonResponse({
      query: {
        pages: {
          60694464: {
            title: "Solarpunk",
            index: 1,
            thumbnail: { source: brokenSolarpunkUrl }
          }
        }
      }
    });
  }
  if (text.includes("wikidata.org") && text.includes("wbsearchentities")) return jsonResponse({ search: [] });
  if (text.includes("graphql.anilist.co") && options.method === "POST") {
    return jsonResponse({ data: { anime: { media: [] }, manga: { media: [] } } });
  }
  if (text.includes("api.tvmaze.com")) return jsonResponse([]);
  if (text.includes("itunes.apple.com")) return jsonResponse({ results: [] });
  if (text.includes("commons.wikimedia.org")) {
    return jsonResponse({
      query: {
        pages: {
          151871672: {
            title: "File:Solarpunk Workshop.png",
            index: 1,
            imageinfo: [{ thumburl: fallbackSolarpunkUrl }]
          }
        }
      }
    });
  }
  throw new Error(`Unexpected URL in resolver test: ${text}`);
};

const retriedSolarpunk = await findImage("Solarpunk", { skipUrls: [brokenSolarpunkUrl] });
assert.equal(retriedSolarpunk.source, "Wikimedia Commons: Solarpunk Workshop");
assert.equal(canonicalImageUrl(retriedSolarpunk.url), canonicalImageUrl(fallbackSolarpunkUrl));
globalThis.fetch = originalFetch;

console.log("Image resolver test passed: source scoring rejects unrelated images and accepts matching media.");

function jsonResponse(data) {
  return {
    ok: true,
    json: async () => data
  };
}
