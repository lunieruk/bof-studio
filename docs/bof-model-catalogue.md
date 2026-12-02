# BOF Studio model catalogue

The model picker in the Image and Video studios shows every model BOF Studio can run, named by what it really is ("Seedream 5.5 · VidLab"), with favourites pinned at the top. Built 2 Dec 2026.

## How the list is built

`GET /api/bof/catalogue?kind=image|video` merges four sources (code in `lib/bof/catalogue/`):

| Source | What is taken | Notes |
|---|---|---|
| VidLab (live, no key) | every image and video model from `https://vidlab.ai/v1/models?kind=...` | name and maker used as VidLab gives them |
| WaveSpeed (live, needs `WAVESPEED_API_KEY`) | only the generation types: text-to-image, image-to-image, text-to-video, image-to-video, video-to-video, reference-to-video, video-extend, digital-human, motion-control | maker comes from the model id prefix. `wavespeed-ai/scail` and `scail-2` are always listed, even with no key |
| kie | not listed. Shown as a `backups: ['kie']` flag on the VidLab rows it backs (Nano Banana Pro, Nano Banana 2, Seedance 2.0 Mini) | kie stays the automatic fallback inside `providers.js` |
| Codex | one row, "GPT Image · Codex (free)" | runs on the ChatGPT plan |

Every row has the same shape (`key, name, maker, route, routeLabel, label, kind, modes, priceFrom, description, tags, example, inputs, params`). The label is always `<real name> · <route>`; upstream tags (KIE_AI) are stripped and a bare number gets its maker in front.

**Duplicates.** `findVidlabMatch` (in `catalogue/wavespeed.js`) says a WaveSpeed model is the same as a VidLab one only when the maker matches, the model name (with only a plain mode word like `text-to-video` or `edit` removed) equals the VidLab id, the kind matches and VidLab can do that mode. "turbo", "spicy", "black-friday" are never plain mode words, so they stay separate rows. No match means two rows. A match is shown once under VidLab with the WaveSpeed route in `alsoOn`. For an image model where one WaveSpeed model covers every mode and costs less, the cheaper WaveSpeed route becomes the row. Video prices are not compared (VidLab bills per second, WaveSpeed's unit is not documented).

**Cache.** About 10 minutes. If VidLab or WaveSpeed is down the last good copy is served and `errors` says so.

## Running a model

`lib/bof/providers.js` keeps every old endpoint in `ROUTES` exactly as before (VidLab first, kie fallback). New: any catalogue key runs generically.

- `vidlab:<id>` goes through the existing `toVidlabInput` (reads the model's params live). No kie fallback. Also sends `generate_audio` and `negative_prompt` when the model has them.
- `wavespeed:<model_id>` goes through `lib/bof/wavespeed.js`: the request body is built from the model's own `api_schema`, POSTed to `https://api.wavespeed.ai/api/v3/<model_id>`, then the returned poll URL is polled; the finished file is saved to `MEDIA_DIR` like the others. The `BOF_STUDIO_MAX_COST_USD` cap (default 3) refuses a model whose `base_price` is over it.
- `codex:gpt-image` goes through `lib/bof/codex-image.js`.

## Codex images

`codex exec -s workspace-write --skip-git-repo-check <prompt> -i <refs...>` in a fresh temp folder, stdin from /dev/null, no permission-skipping flag. The newest image Codex wrote is moved to `MEDIA_DIR`; the temp folder is always deleted. One job at a time (the rest queue), 6 minute timeout. Codex's login files are never read.

| Env var | Default | Meaning |
|---|---|---|
| `BOF_CODEX_BIN` | `codex` | path to the Codex binary |
| `BOF_CODEX_MODEL` | unset | passed as `-m` only when set |
| `BOF_CODEX_DAILY_CAP` | 30 | images per UTC day, counted in `MEDIA_DIR/codex-usage.json`; past it the studio gets a 429 with a plain message. A job that is accepted counts even if it later fails |

## Favourites and stars

- Every successful submit appends `{ts, key, kind}` to `MEDIA_DIR/model-usage.jsonl`. Old ids are logged under their VidLab key.
- Manual stars live in `MEDIA_DIR/model-stars.json` (`POST /api/bof/catalogue/star {key, starred}`), so every browser agrees.
- "Your favourites" = stars first, then the top 5 by use in the last 30 days, topped up from the seeds when there is little usage. The seeds are one constant, `SEED_FAVOURITES` in `catalogue/favourites.js` (Haris's real defaults: images Nano Banana Pro, GPT Image · Codex, Seedream 5.5, Nano Banana 2; video Seedance 2.0, Seedance 2.0 Mini, Kling 3.0 Omni, SCAIL-2).

## The picker

`packages/studio/src/components/prompt/CatalogueModelPicker.jsx`: search, route and mode chips, Your favourites, Featured, All models by maker (collapsible, with counts), and a detail pane. Picking a row either selects the studio's old model (VidLab models the 16 old ids already run) or registers the row with `catalogueAdapter.js`, which turns its params into the Muapi-shaped `inputs` the existing aspect ratio, resolution, duration and reference-image controls read. Nothing in those controls was rewritten.

## Rolling back

- Quick: make `/api/bof/catalogue` fail (for example unset nothing, just block it) and both studios fall back to the old static 16-model list by themselves.
- Full: `git revert` the model-catalogue commits. The usage and star files in `MEDIA_DIR` are harmless to leave.
- The 16 old ids never depended on the catalogue, so they work either way.

## Not proven here (check on bof-01)

See the handover note: WaveSpeed's model-list URL and `base_price` unit, Codex writing the picture into its working folder and taking several `-i` files, and the picker running in a real browser (it was written without `next build`).
