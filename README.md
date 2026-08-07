# Pairwise Ranker

A browser-only pairwise ranking app for sorting movies, shows, anime, ideas, products, or any other named items into a full 1..X preference list.

## Features

- Multiline item input with duplicate cleanup.
- Optional comparison prompt.
- Client-side entity-style image lookup from public no-key sources, using lightweight thumbnails and local fallbacks.
- Configurable image source priority, defaulting to Movie / TV / Anime with Apple Catalog kept as the last fallback before Wikipedia.
- Human-friendly binary insertion pairwise sorting.
- Keyboard controls: left/right arrows and A/D.
- Tap and drag-card controls on mobile.
- Fast selection animation with reduced-motion support.
- LocalStorage persistence for draft input, image cache, progress, and results.
- Persistent light/dark mode switch.
- Numbered results with hover/focus image preview.
- Optional horizontal result cards.
- Reset, undo, copy, CSV export, JSON export, and JSON import.
- No backend, build step, database, or API key.

## Run Locally

```bash
npm run dev
```

Then open:

```text
http://localhost:4173
```

The app can also be opened by serving this folder with any static web server.

## Deploy To GitHub Pages

1. Create a GitHub repository.
2. Copy the contents of this folder into the repository root.
3. Commit and push the files.
4. In GitHub, open `Settings > Pages`.
5. Set `Source` to `GitHub Actions`.
6. Push to `main`, or run the `Deploy to GitHub Pages` workflow manually.

Because the app uses relative asset paths and has no build step, it works from either a user/organization Pages site or a project Pages path like `https://username.github.io/repo-name/`.

## Cache Busting

Deploys generate `app-manifest.json` with a hash of the published app files. The page fetches that manifest with a no-cache request, then loads CSS and JavaScript with `?v=<hash>` URLs so browsers pick up new files after each push. The app also loads the image resolver with the same hash and clears stored resolved image URLs when the app hash changes, so old Wikipedia-first thumbnails do not survive a new deploy. Run `npm run manifest` if you want to refresh the manifest locally without starting the preview server.

## Image Lookup

The browser queries public sources in the selected priority order. The default Movie / TV / Anime profile checks TVMaze show art, AniList anime/manga covers, Wikidata Commons-media claims, Wikimedia Commons file search, Apple Catalog artwork, exact Wikipedia article titles, and scored Wikipedia search. Apple Catalog stays late because it is broad and can otherwise overmatch.

Lookup is treated as entity resolution rather than first-result search. Each source can return several candidates; the app normalizes titles, aliases, years, media type, source rank, and lightweight popularity signals, then accepts only confident matches or clear winners. Ambiguous titles can intentionally remain unresolved instead of showing a wrong image. You can add optional hints directly in the item list, such as `anime: Monster`, `tv: Dark`, `movie: Crash`, or `Alien (1979)`.

Requests use public browser-accessible endpoints and thumbnail-sized images where the source supports it. If an image URL fails to load, the app removes it from cache, skips it on retry, and looks for another source. If no usable image can be found or the network is unavailable, the app uses a deterministic local placeholder.

## Data Storage

All state is stored on the current device in `localStorage`.

- `pairwise-ranker-state-v1`: draft text, current ranking session, progress, and results.
- `pairwise-ranker-image-cache-v5`: resolved thumbnail URLs and entity metadata for previously seen item names.

Use `Reset` in the app to start over. Browser site-data controls can also clear saved state.
