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

**Duplicates.** `findVidlabMatch` (in `catalogue/wavespeed.js`) says a WaveSpeed model is the same as a VidLab one only when the maker matches, the model name (with only a plain mode word like `text-to-video` or `edit` removed) equals the VidLab id, the kind matches and VidLab can do that mode. "turbo", "spicy", "black-friday" are never plain mode words, so they stay separate rows. No match means two rows. A match is shown once under VidLab with the WaveSpeed route in `alsoOn`. For an image model where one WaveSpeed model covers every mode and costs less, the cheaper WaveSpeed route becomes the row. Only image prices are compared. Video prices are never compared: both routes quote per second, but WaveSpeed's `base_price` is per second at the base resolution only, so the real price is checked before each run.

**Cache and fallbacks.** About 10 minutes, but only about 30 seconds after any source failed, so a blip heals quickly. If VidLab or WaveSpeed is down the last good copy is served and `errors` says so. If the VidLab list has never loaded, the answer carries `degraded: true` and both studios show their old built-in picker with a small note (the browser looks again about every 30 seconds). The WaveSpeed list call has a 15 s timeout. A VidLab model whose status is not `operational` stays in the list, marked with its status; only one VidLab marks `removed` is dropped, and a row an old endpoint still runs on is never dropped.

## Running a model

`lib/bof/providers.js` keeps every old endpoint in `ROUTES` exactly as before (VidLab first, kie fallback). New: any catalogue key runs generically.

- `vidlab:<id>` goes through the existing `toVidlabInput` (reads the model's params live). No kie fallback. For these catalogue models it also sends every input the model's own `params` declare and the studio sends: `video` (from `video`, `video_url`, `videos_list` or `video_files`), `audio`, `end_image` (from `end_image`, `last_image` ...), plural `videos`/`audios`, `generate_audio`, `negative_prompt`, and any other declared scalar field with a matching name (`mode`, `text`, `accent` ...). A declared required video or picture that is missing is a plain 400. The 16 old ids are unchanged: `tests/legacyPayloads.test.mjs` snapshots their exact payloads. The file slots take plain URL strings: that shape is a guess from the params names, not yet seen on a live job (see Not proven).
- `wavespeed:<model_id>` goes through `lib/bof/wavespeed.js`: the request body is built from the model's own `api_schema`, POSTed to `https://api.wavespeed.ai/api/v3/<model_id>`, then the returned poll URL is polled; the finished file is saved to `MEDIA_DIR` like the others. Before every submit the adapter calls `POST https://api.wavespeed.ai/api/v3/model/price` with `{model_id, inputs}` (the exact final inputs) and refuses when that call fails, answers non-200 or code 4006 (media length unreadable), has no numeric price, or `discounted_price` (else `price`) is over `BOF_STUDIO_MAX_COST_USD`. A missing, zero or non-numeric cap means the default of 3, never no cap. `base_price` is never used for the cap: for video it is per second at the base resolution.
- `codex:gpt-image` goes through `lib/bof/codex-image.js`.

**Cross-site guard.** Every POST to `/api/api/v1/...` (generation, upload, poll) is refused with 403 when the browser says it came from another site (`Sec-Fetch-Site` other than `same-origin` or `none`), using the same `isCrossSite` check as the catalogue and star routes. Generation POSTs must also be `application/json` (415 otherwise). The studio's own `fetch` is same-origin and sends JSON, so it is unaffected. Code: `lib/bof/request-guard.js`.

## fal.ai (added 10 Dec 2026)

- **Route.** `fal:<endpoint_id>` (lib/bof/fal.js, lib/bof/catalogue/fal.js). Listed only when `FAL_KEY` is in the server env. The list is `DEFAULT_FAL_MODELS` (Seedance 2.0 Fast, Seedance 2.5 reference / Flash, Kling 4.0 / Flash, Kling 3.0 Standard / Pro, Kling O3 reference); `BOF_FAL_INCLUDE` (comma-separated endpoint ids) overrides it.
- **Price.** Every run is priced first by fal's own estimate (`POST /v1/models/pricing/estimate`) with the exact body; it runs only if the estimate is complete and estimate x 1.1 fits under the per-generation cap. Left out because fal cannot price them in advance: Veo 3.1, Seedance 2.5 image-to-video, and any video or sound input. The picker's "from $x/s" is the estimate of each model's cheapest ordinary 5 s run.
- **Paid runs are never lost.** A record is written to `MEDIA_DIR/jobs` before spending and updated with fal's request id after; the 5-minute sweep (started at server boot by `instrumentation.js`) saves finished fal renders even if the page closed. fal keeps results about 1 hour.
- **Proven** (10 Dec 2026, bof-01, through the Studio page): Seedance 2.0 Fast text to video, 5 s 480p 9:16, estimate $0.5671 = billed $0.5671; file saved and shown in history.

## Codex images

`codex exec --json -s workspace-write --skip-git-repo-check <prompt> -i <refs...>` in a fresh temp folder, stdin from /dev/null, no permission-skipping flag, started detached in its own process group.

- **Environment.** Codex gets only `PATH, HOME, CODEX_HOME, LANG, LC_ALL, TMPDIR, USER` (whichever are set). No VidLab, kie, WaveSpeed, Anthropic or xAI key reaches it.
- **References.** `/api/media/<safe name>` (copied from `MEDIA_DIR`) or an https link on a trusted host: `vidlab.ai` and subdomains, `*.wavespeed.ai`, `*.kie.ai` (CloudFront removed 2 Dec after review: anyone can host on it), `*.aiquickdraw.com` (list: `REF_HOSTS` in `lib/bof/codex-image.js`). Studio uploads go to VidLab (`/v1/uploads`), so VidLab's own hosts are the "studio upload host". No redirects, 20 s per fetch, 20 MB, and the response must be a png, jpeg, webp or gif.
- **Collecting the picture.** The thread id comes from the `thread.started` event; the picture is taken only from `CODEX_HOME/generated_images/<thread id>` and deleted there. No thread id means the job fails with a clear message. There is no "newest picture in the folder" fallback, because that folder also holds other Codex pictures.
- **Time.** One 6 minute limit covers fetching the references and running Codex. On timeout the whole process group is killed (`SIGKILL` to `-pid`). The temp folder is always deleted. One job at a time (the rest queue).
- **In the browser.** The Image Studio polls Codex jobs for about 8 minutes (other image models: 2). Choosing a Codex model forces the picture count to 1 and disables the stepper. Codex's login files are never read.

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

See the handover note. Still unproven after round 2 (needs a live check on bof-01, never on the Mac with keys): WaveSpeed's model-list URL (`GET /api/v3/models` is a guess; the price endpoint and the `base_price` per-second unit were measured by the orchestrator on 2 Dec); Codex taking several `-i` files; the VidLab file-slot shape (`video`, `audio`, `end_image` as URL strings); and the picker, the reload restore and the Codex polling running in a real browser (written without `next build`; the JSX was only syntax-checked with `bun build --no-bundle`).
