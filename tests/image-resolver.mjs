import assert from "node:assert/strict";
import {
  canonicalImageUrl,
  findImage,
  isLikelyWrongImage,
  parseMediaHint,
  resolveImage,
  scorePageTitle
} from "../src/image-resolver.js";

const originalFetch = globalThis.fetch;

assert.equal(scorePageTitle("Arrival", "Arrival (film)"), 100);
assert.equal(scorePageTitle("Spirited Away", "Hayao Miyazaki"), 0);
assert.ok(scorePageTitle("Madoka Magica", "Puella Magi Madoka Magica") >= 70);
assert.equal(
  isLikelyWrongImage("Spirited Away", {
    status: "loaded",
    source: "Wikipedia: Hayao Miyazaki"
  }),
  true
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
assert.deepEqual(parseMediaHint("Alien (1979)"), {
  title: "Alien",
  rawTitle: "Alien (1979)",
  type: "",
  year: 1979
});

let deathNoteAniListCalls = 0;
globalThis.fetch = async (url, options = {}) => {
  const text = String(url);
  assert.equal(text.includes("api.themoviedb.org"), false);
  if (text.includes("graphql.anilist.co") && options.method === "POST") {
    return jsonResponse({
      data: {
        anime: {
          media: [
            {
              id: 431,
              seasonYear: 2001,
              popularity: 650000,
              title: { romaji: "Sen to Chihiro no Kamikakushi", english: "Spirited Away", native: "千と千尋の神隠し" },
              synonyms: ["Spirited Away"],
              coverImage: { large: "https://example.test/anilist-spirited-away.jpg" }
            }
          ]
        },
        manga: { media: [] }
      }
    });
  }
  throw new Error(`Unexpected URL in AniList-only test: ${text}`);
};

const anilistImage = await findImage("Spirited Away");
assert.match(anilistImage.source, /^AniList Anime:/);
assert.equal(anilistImage.url, "https://example.test/anilist-spirited-away.jpg");
assert.equal(anilistImage.entity.provider, "anilist");
assert.ok(anilistImage.confidence >= 0.9);
globalThis.fetch = originalFetch;

globalThis.fetch = async (url, options = {}) => {
  const text = String(url);
  if (text.includes("api.themoviedb.org")) {
    assert.match(options.headers?.Authorization || "", /^Bearer eyJtest-read-token$/);
    return jsonResponse({
      results: [
        {
          id: 348,
          media_type: "movie",
          title: "Alien",
          original_title: "Alien",
          release_date: "1979-05-25",
          poster_path: "/alien.jpg",
          popularity: 140
        },
        {
          id: 77,
          media_type: "tv",
          name: "Alien Newsdesk",
          original_name: "Alien Newsdesk",
          first_air_date: "2019-02-27",
          poster_path: "/alien-newsdesk.jpg",
          popularity: 8
        }
      ]
    });
  }
  if (text.includes("graphql.anilist.co") && options.method === "POST") {
    return jsonResponse({ data: { anime: { media: [] }, manga: { media: [] } } });
  }
  throw new Error(`Unexpected URL in TMDB movie test: ${text}`);
};

const tmdbMovie = await findImage("movie: Alien (1979)", { tmdbCredential: "eyJtest-read-token" });
assert.match(tmdbMovie.source, /^TMDB Movie: Alien/);
assert.equal(tmdbMovie.url, "https://image.tmdb.org/t/p/w780/alien.jpg");
assert.equal(tmdbMovie.entity.provider, "tmdb");
assert.equal(tmdbMovie.entity.type, "movie");
assert.equal(tmdbMovie.entity.year, 1979);
globalThis.fetch = originalFetch;

globalThis.fetch = async (url, options = {}) => {
  const text = String(url);
  if (text.includes("api.themoviedb.org")) {
    const parsed = new URL(text);
    assert.equal(parsed.searchParams.get("api_key"), "short-api-key");
    return jsonResponse({
      results: [
        {
          id: 1396,
          media_type: "tv",
          name: "Breaking Bad",
          original_name: "Breaking Bad",
          first_air_date: "2008-01-20",
          poster_path: "/breaking-bad.jpg",
          popularity: 300
        }
      ]
    });
  }
  if (text.includes("graphql.anilist.co") && options.method === "POST") {
    return jsonResponse({ data: { anime: { media: [] }, manga: { media: [] } } });
  }
  throw new Error(`Unexpected URL in TMDB api_key test: ${text}`);
};

const tmdbTv = await findImage("tv: Breaking Bad", { tmdbCredential: "short-api-key" });
assert.match(tmdbTv.source, /^TMDB TV: Breaking Bad/);
assert.equal(tmdbTv.entity.type, "tv");
globalThis.fetch = originalFetch;

globalThis.fetch = async (url, options = {}) => {
  const text = String(url);
  if (text.includes("api.themoviedb.org")) {
    return jsonResponse({
      results: [
        {
          id: 100,
          media_type: "tv",
          name: "Death Note",
          original_name: "Death Note",
          first_air_date: "2015-07-05",
          poster_path: "/tv-death-note.jpg",
          popularity: 90
        }
      ]
    });
  }
  if (text.includes("graphql.anilist.co") && options.method === "POST") {
    deathNoteAniListCalls += 1;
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

const tmdbFirstResolution = await resolveImage("Death Note", { tmdbCredential: "eyJtest-read-token" });
assert.equal(tmdbFirstResolution.match.provider, "tmdb");
assert.equal(tmdbFirstResolution.match.type, "tv");
assert.equal(tmdbFirstResolution.alternatives.length, 1);
assert.equal(deathNoteAniListCalls, 0);

const hintedResolution = await resolveImage("anime: Death Note", { tmdbCredential: "eyJtest-read-token" });
assert.equal(hintedResolution.match.provider, "anilist");
assert.equal(hintedResolution.match.type, "anime");
assert.ok(hintedResolution.confidence >= 0.9);
assert.equal(deathNoteAniListCalls, 1);
globalThis.fetch = originalFetch;

globalThis.fetch = async (url, options = {}) => {
  const text = String(url);
  assert.equal(text.includes("api.themoviedb.org"), false);
  if (text.includes("graphql.anilist.co") && options.method === "POST") {
    return jsonResponse({ data: { anime: { media: [] }, manga: { media: [] } } });
  }
  throw new Error(`Unexpected URL in no-TMDB-credential test: ${text}`);
};

const unresolvedMovie = await findImage("movie: Alien");
assert.equal(unresolvedMovie, null);
globalThis.fetch = originalFetch;

const game = (id, title, steamAppID = null) => ({
  gameID: id, external: title, steamAppID, thumb: `https://example.test/${id}.jpg`
});
const gameRequests = [];
globalThis.fetch = async (url) => {
  gameRequests.push(new URL(url));
  const title = url.searchParams.get("title");
  if (title === "Portal 2") return jsonResponse([
    game("mod", "Portal 2 Bhop"),
    game("portal", "Portal 2", "620")
  ]);
  if (title === "Doom") return jsonResponse([
    game("dojo", "DOOM", "1"), game("arena", "DOOM", "2")
  ]);
  if (title === "Battlefield 2042") return jsonResponse([game("battlefield", title)]);
  throw new Error("Game catalog unavailable.");
};
const gameMode = { imageMode: "games", tmdbCredential: "unused-token" };
const portal = await findImage("Portal 2", gameMode);
assert.equal(portal.source, "Steam: Portal 2");
assert.equal(portal.entity.type, "game");
assert.equal(portal.url, "https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/620/library_600x900.jpg");
assert.equal((await findImage("Portal 2", { ...gameMode, skipUrls: [portal.url] })).url, "https://example.test/portal.jpg");
assert.equal(await findImage("Doom", gameMode), null);
assert.equal((await findImage("Battlefield 2042", gameMode)).source, "CheapShark: Battlefield 2042");
assert.equal(await findImage("Unavailable game", gameMode), null);
assert.ok(gameRequests.every((url) => url.hostname === "www.cheapshark.com" && !url.searchParams.has("api_key")));
globalThis.fetch = originalFetch;

console.log("Image resolver test passed: media and game modes resolve exact matches and reject ambiguous titles.");

function jsonResponse(data) {
  return {
    ok: true,
    json: async () => data
  };
}
