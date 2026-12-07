# BOF Studio prompt writer

A "Write prompt" strip under the prompt box in the Image and Video studios. Claude (API key or Haris's subscription), Grok or Gemini writes the prompt, it lands in the box, Haris edits it, Generate is unchanged.

- **Write**: Haris says what he wants (and may attach pictures); the writer returns one paste-ready prompt for the generator he is using.
- **Stylist** (images only): Haris types a product in his own words; the writer fills outfit slots from the styling rulebook and the app assembles the full prompt. The app, not the model, writes the reference lines (`Use @image_N for her face...`), the jewellery and hair line, the bedroom setting (with "plain white phone case") and the ending.
- **Auto** (images only, separate mode): Haris attaches the face plus up to 7 more pictures (8 in all) and says what he wants. The writer says what each picture is; the app writes every `@image_N` line from that list. See "Auto mode" below.

Code: `lib/bof/prompt-writer/` (no `next/*` imports), route `app/api/bof/prompt/route.js`, UI `packages/studio/src/components/prompt/PromptWriterBar.jsx`, browser helper `packages/studio/src/promptWriter.js`. Tests: `node --test tests/promptWriter*.test.mjs` (no install needed).

## API

`GET /api/bof/prompt` lists writers (`available`, `reason`) and the caps. `POST /api/bof/prompt` body:
`{ mode: "write"|"stylist"|"auto", target: "image"|"video", writer, model, brief, image_urls[], model_name, face_picture? }`.
Success: `{ ok, prompt, notes, warnings[], usage, cost_usd, cost_note, ms, model, rulebook_version, fixed_blocks_version }`. Auto adds `pictures[]` (`{ n, role, label, slot?, noun?, of? }` for every picture), `auto_version` and `needs_check`.
Errors: `{ detail, error, code }` with codes `bad_request` 400, `image_unreadable` 400, `cost_cap` 402, `cross_site` 403, `refusal` 422, `daily_cap` 429, `busy` 429 (Gemini or Claude-subscription queue full), `provider_error` / `bad_format` / `truncated` 502, `writer_unavailable` 503, `timeout` 504. `bad_format` also returns `raw`.

## Environment variables (names only)

| Name | Meaning | Default |
|---|---|---|
| `ANTHROPIC_API_KEY` | Claude writer | none (writer greyed out) |
| `XAI_API_KEY` | Grok writer | none |
| `BOF_GROK_ENABLED` | `1` shows Grok in the picker (set after the live proof) | off |
| `BOF_GEMINI_ENABLED` | `1` enables Gemini (set after the agy file-read test passes) | off |
| `BOF_AGY_BIN` | path to the agy binary | `agy` |
| `BOF_AGY_MODEL` | agy model | `gemini-4-neon-medium` |
| `BOF_AGY_DAILY_MAX` | agy requests per UTC day | 40 |
| `BOF_PROMPT_MAX_COST_USD` | per-call cap | 0.25 |
| `BOF_PROMPT_DAILY_CAP_USD` | daily cap (UTC day) | 5 |
| `BOF_PROMPT_EFFORT` | Claude effort | `medium` |
| `BOF_PROMPT_CLAUDE_FALLBACK` | `0` turns off the server-side refusal fallback | on |
| `BOF_PROMPT_PRICES_JSON` | price overrides, e.g. `{"grok-4.7":{"in":2,"out":6}}` | built-in table |
| `BOF_PROMPT_IMAGE_HOSTS` | extra hosts pictures may be fetched from (comma list) | `vidlab.ai` and subdomains |
| `BOF_STUDIO_MEDIA_DIR` | where the log is written | `.bof-media` |
| `BOF_CLAUDE_SUB_ENABLED` | `1` shows "Claude Opus 5.5 (your subscription)" in the picker | off (hidden) |
| `BOF_CLAUDE_OAUTH_TOKEN_FILE` | path to a file holding the `claude setup-token` login token (file only, never the value in env) | none (writer greyed out) |
| `BOF_CLAUDE_BIN` | path to the `claude` binary | `claude` |
| `BOF_PROMPT_DEFAULT_WRITER` | writer id the picker and a writer-less request default to, e.g. `claude-sub` (unknown or hidden id: ignored) | Claude Opus 5.5 |
| `BOF_PROMPT_HIDDEN_WRITERS` | writers to hide from the menu AND refuse on the server: comma list of ids (`claude,grok`) or `id:model` (`claude:claude-sonnet-5-5`). Live since 2 Dec 2026: `claude,grok` (free ones only) | none |
| `BOF_PROMPT_FREE_LABELS` | `1` puts the cost in each writer's name ("· your Max plan (free)", "· pay per use") | off |

## Spend control

Per-call cap: the output budget is whatever the cap leaves after the estimated input (`ceil(chars/3.5) + 2500 per picture`); if input alone is over the cap, or under 1500 output tokens remain, the call is refused (402) before any provider is contacted. Daily cap: the per-call cap is reserved against today's total when a call starts, replaced by the real cost when it finishes, released on failure. No call is retried automatically. Prices (USD per million tokens): Claude Opus 5.5 4/20, Sonnet 5.5 2/10 (confirmed 1 Dec 2026), Grok 4.7 2/6 (**unverified**).

## Log

One JSON line per call at `$BOF_STUDIO_MEDIA_DIR/prompt-writer-log.jsonl`: time, mode, target, writer, model, tokens, cost, ms, code, picture count, the brief and the final prompt. Never keys, headers, image data or raw model output.

## Pictures

Uploaded pictures are remote (VidLab links). Only https links on `vidlab.ai`, its subdomains, or `BOF_PROMPT_IMAGE_HOSTS` are fetched (no redirects, 10 s, 12 MB max, type checked from the file bytes). With `sharp` installed they are shrunk to 1568 px JPEG; without it a picture over 3.5 MB is refused. The Stylist shows the writer only the first two pictures and asks which is the face and which the product (`<picture_roles>`); the reference lines use the numbers the writer reports.

## Gemini via agy

agy gets a whole task in a throwaway folder (`TASK.md` plus the pictures), started with `--sandbox --mode plan`, no shell, no permission-skipping flag, a scrubbed environment, detached (the whole process group is killed on timeout). One run at a time plus one queued. Measured 1 Dec 2026 on the Mac (agy 1.5.21): reading files inside the folder works with no prompt; reading a file outside it is auto-denied in headless mode. `--disable-slash-commands` turns `--mode plan` into a no-op, so it is not passed. If agy reports an authentication error, Gemini is marked unavailable until the server restarts.

## Claude on the subscription (`claude-sub`)

Why: Haris pays for Claude Max, so prompts written through his subscription have no per-call charge, where the API key costs per write. Anthropic allows the unmodified Claude Code binary with the user's own login in scripts (`claude setup-token` makes a `CLAUDE_CODE_OAUTH_TOKEN` "for CI pipelines and scripts"). So the server only ever **spawns the real `claude` binary**; the token is never used in our own HTTP calls.

- **Route.** Adapter `adapters/claudeCode.js`, modelled on the agy one: a throwaway folder with `TASK.md` (system + user text) and `picture-N.<ext>` (each picture keeps its own number), then `claude -p "<read TASK.md and the pictures, reply with the tagged answer only>" --output-format json --model claude-opus-5-5 --tools Read --allowedTools Read --setting-sources "" --strict-mcp-config --no-session-persistence`, cwd = the folder, stdin ignored, no shell, detached; the whole process group is killed at 170 s (inside the browser's 180 s wait). The folder is removed afterwards. `--bare` is not used: it never reads a subscription login.
- **Environment.** Every `*KEY`/`*TOKEN`/`*SECRET`/`*PASSWORD`/`*CREDENTIAL`/`*COOKIE` variable and every `ANTHROPIC_*`/`CLAUDE_CODE_*` variable is dropped (so `ANTHROPIC_API_KEY` can never make the CLI fall back to paid API billing); then `CLAUDE_CODE_OAUTH_TOKEN` is set from the token file (trimmed). The token never appears in arguments, logs, error messages or answers (an answer that contains it is refused).
- **Output.** `result` is the answer; `is_error`, bad JSON or an empty result is `provider_error`. `total_cost_usd` in the CLI's output is notional on a subscription and is ignored: `cost_usd` is `null`, `cost_note` "Claude Max subscription, no per-call charge", and the call reserves nothing against the per-call or daily cap. No server-side refusal fallback.
- **Login expired.** "Failed to authenticate" / a 401 marks the writer unavailable ("Claude subscription login on this server has expired or been revoked") until the server restarts. Fix: make a new token with `claude setup-token`, put it in the token file, restart.
- **Queue.** One running plus one queued, then `busy` 429. No daily request count (the plan's own limits apply).
- **Auto.** Labelling accuracy is measured per writer route and model (`AUTO_MEASURED_MODELS` holds `"<writer>:<model>"` keys). `claude-sub` is not in it yet, so its Auto results are held with the "not been measured" warning until `node scripts/auto-label-eval.mjs <folder> --writer claude-sub` has been run on bof-01 and the key `claude-sub:claude-opus-5-5` added.

## Grok on the membership (`grok-sub`)

Why: Haris pays for a grok.com membership, so prompts written through it have no per-call charge, where the xAI API key costs per write (Haris, 2 Dec 2026: free writers only). Switched off unless `BOF_GROK_SUB_ENABLED=1`; with `BOF_PROMPT_FREE_LABELS=1` it shows as "Grok 4.7 · your Grok membership (free)".

- **Route.** Adapter `adapters/grokSub.js`: the unmodified Grok Build CLI (`grok -p`) in a throwaway `/tmp/bofgrok-<uuid>` folder with `TASK.md` and `picture-N.<ext>`, detached, stdin closed, process group killed after 170 s, folder and Grok's session for it removed afterwards. `BOF_GROK_BIN` names the program (bof-01: `/home/haris/.local/bin/grok`, because the service's PATH has no `~/.local/bin`).
- **Version and login.** bof-01 runs grok **1.0.92**, the same as the Mac. MEASURED (3 Dec 2026): 2.0.7 (the "unified" channel) signs in only through Cursor and did not read a grok.com login; 1.0.92 reads `~/.grok/auth.json`, made by `grok login` on the Mac (x.ai's own device page) and copied to bof-01. Every call passes `--no-auto-update`. Reinstall: `curl -fsSL https://x.ai/cli/install.sh | bash -s 1.0.92`.
- **Confinement.** `--tools read_file`, `--permission-mode dontAsk`, `--deny MCPTool(*)`, `--disable-web-search --no-memory --no-subagents --no-plan`, and `--deny Read(...)` rules that leave read_file only this run's folder (every other name at each level, exact prefixes, dotfiles, `~/` and `~user` spellings denied). Grok's own `--sandbox` needs bubblewrap, which Ubuntu 24.04's AppArmor blocks for normal users. Claude Code / Cursor instructions, skills, hooks, agents and MCP servers are switched off with `GROK_{CLAUDE,CURSOR}_*_ENABLED=false`. MEASURED (3 Dec 2026, bof-01, real adapter): /etc/hostname, //etc/hostname, a /tmp dotfile, another run's folder, ../ escapes, /tmp/bofgrok/, Studio's `.env.local`, `~haris/...`, `~/../../proc/self/environ`, /proc/self/environ and the login file were all refused; the task folder's own TASK.md was read; asking for `search_tool`/`use_tool` got "NO_TOOL". Control without the rules read /etc/hostname.
- **Sealed settings folder.** Grok runs with `GROK_HOME=/home/haris/.bof-grok` (`BOF_GROK_SUB_HOME` overrides), never `~/.grok`. It holds the membership login (`auth.json`, mode 600) and only what Grok writes there itself. Before every write the folder is checked against a fixed list of entries (`SEALED_ENTRIES`) and its `config.toml` against the exact lines Grok writes (`SEALED_CONFIG_LINES`); any other entry or line (rules, skills, hooks, plugins, MCP servers, a key in any TOML spelling), or an `/etc/grok` or `~/.agents` folder, stops the writer. MEASURED (Codex re-check NO-GO, 7 Dec 2026: a regex on `~/.grok/config.toml` missed quoted/dotted TOML keys, and native MCP servers and rule files were not covered; fixed this way): on bof-01 a planted `rules/` folder and a quoted `"api_key"` line each stopped the writer before Grok started. `search_tool`/`use_tool` are removed with `--disallowed-tools` (measured: without it, search_tool ran and listed nothing).
- **Billing.** Every `*KEY`/`*TOKEN`/`*SECRET`... variable and every `GROK_*`/`XAI_*` variable is dropped, so `XAI_API_KEY` never reaches the CLI, and the sealed config check refuses any per-model key. Cost fields in the CLI's output are notional and ignored.
- **Output.** `--output-format streaming-json`; only text/tool_call/end/error lines are kept (tool results echo every picture as base64, megabytes per write), and only the text after the last file read is the answer (Grok narrates before reading). A stop other than `end_turn` is an error; an answer that echoes any part of the login is refused.
- **Thinking level.** Fixed at `low` (`BOF_GROK_SUB_EFFORT` overrides). MEASURED (3 Dec 2026, Auto, 7 pictures): medium took 103-285 s, past the browser's 180 s wait; low took 55-65 s (4-picture set 39-57 s) with every label right.
- **Auto.** MEASURED (3 Dec 2026, `scripts/auto-label-eval.mjs`, shuffled, low): 44/44 pictures right over 8 runs (7-picture set x4, 4-picture clash set x4), so `grok-sub:grok-4.7` is in `AUTO_MEASURED_MODELS`. At medium it was also 29/29 but too slow. Every clash note kept all attached pieces.
- **Login expired.** "Not signed in" marks the writer unavailable until restart; sign in again with `grok login` on the Mac, copy its `~/.grok/auth.json` to bof-01's `/home/haris/.bof-grok/auth.json` (mode 600), then delete the Mac's copy so only one copy refreshes the login.

## Updating the styling rulebook

1. `cp` the new `CATALOGUE-MERGED.md` from the research folder over `lib/bof/prompt-writer/rulebook/CATALOGUE-MERGED.md` (never retype it).
2. `shasum -a 256` it; put the hash in `RULEBOOK_SHA256` and a new date in `RULEBOOK_VERSION` in `lib/bof/prompt-writer/rulebook.js`.
3. Edit `rulebook/house-rulings.md` if a ruling changed (each carries its source and date).
4. `node --test tests/promptWriter*.test.mjs`.

If the file and the hash disagree the Stylist refuses to run.

## Persona picker

In Stylist mode a "Face" menu lists the personas on the server. Picking one attaches her face as picture 1 (with a name badge on the thumbnail), so Haris adds only the product photo. Each pick fetches the face from this server and uploads it fresh to VidLab, so a stored link can never expire. The Stylist then sends `face_picture: 1` with the request: the writer is told picture 1 is her face (already known) and the other picture is the product, and the app fixes the roles itself (`@image_1` face, `@image_2` product) instead of reading them from the writer's `<picture_roles>`. The image generator receives the same list in the same order, so the face is `@image_1` there too.

**Where the faces live.** The repo is public, so no face image is ever committed. They sit on the server's disk in the directory named by `BOF_PERSONAS_DIR` (on bof-01: `/home/<user>/bof-studio-personas`, shared by the live and test copies). If the variable is unset or the directory or `personas.json` is missing, the list is simply empty and the Face menu is hidden.

`personas.json`:

```json
[{ "id": "example", "name": "Example", "face": "example-face.jpg" }]
```

- `id`: lower-case letters, digits and `-`, 1-32 characters.
- `name`: shown in the menu and on the badge.
- `face`: a bare file name in the same directory (no `/`, `\` or `..`). JPEG, PNG or WebP (checked from the file's bytes), at most 8 MB.

**Adding a persona later.** Copy the image into the directory on the server, add one entry to `personas.json`, and reload the Studio page. No rebuild or restart is needed (the files are read on each request).

**API.** `GET /api/bof/personas` returns `{ "personas": [{ "id", "name" }] }`. `GET /api/bof/personas/<id>/face` returns the image bytes with the sniffed `Content-Type`, `Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff` (404 unknown id, 422 not a usable image). Both refuse cross-site requests. `POST /api/bof/prompt` accepts an optional `face_picture` (Stylist and Auto): an integer from 1 to the number of pictures the writer is shown (Stylist at most 2, Auto all attached), otherwise 400. The Face menu shows in Stylist and Auto.

## Auto mode

Why: with a face and several product photos, a wrong picture number names the wrong product and wastes a generation. Auto is a separate mode; Write and Stylist are unchanged (`tests/promptWriterStylistFrozen.test.mjs` pins their task text, assembled prompt, validation messages and two-picture load to hashes taken before Auto existed).

- **Pictures.** All attached pictures are shown, numbered as attached (the generator gets the same list). At most `MAX_AUTO_PICTURES` (8); 9 or more is refused, never sliced. The same link twice is refused, because the generator drops repeated links and every later number would shift.
- **What the writer returns.** A `<pictures>` list, one line per picture: `face`, `product | slot | noun | details | logo=…`, `pose | …`, `scene | …`, `same_as M` or `unknown | why`; then the outfit tags as in the Stylist plus `<setting>` (`default` or one sentence) and `<conflicts>`. It never writes `@image` or "picture N" anywhere else (that is a `bad_format`).
- **The brief tells it** that product photos often show a different model wearing the product, that she is not Chelsea and not the product, to name the garment being sold and to treat the other clothes in that photo as styling.
- **Fail closed.** A missing, repeated, unreadable or `unknown` line gets no reference line and a warning naming the picture. With `face_picture` the app fixes the face; any other face claim is unknown. Two products in the same slot, the same noun twice, a product not in the outfit, a note of Haris's that does not match, or the writer reporting a `<conflicts>` line all warn. Any warning sets `needs_check`, and the bar holds the prompt behind "Apply written prompt" instead of putting it in the box.
- **Haris's notes.** "picture 6 is the bag" (also pic/photo/image/@image_6, digits or one to eight) is passed to the writer as a claim to check against the photo, never used to rewrite a number.
- **Writers.** Labelling is measured only for the `"<writer>:<model>"` keys in `AUTO_MEASURED_MODELS` (Claude API Opus 5.5: 79 of 79 pictures right over 13 runs; Gemini 42/42); the same model through another route (e.g. `claude-sub`) is unmeasured until it has its own eval. Any other writer, including the refusal fallback, adds "Labelling has not been measured for … yet" and is held.
- **The bar.** A third button (label in `AUTO_MODE_LABEL`), the Face menu, and after each write a strip of 28 px thumbnails with each picture's number and label (unknown in amber). The picture list a prompt was written for is kept in local storage; while the box holds `@image_` numbers and the attached pictures differ, the bar shows a persistent warning to write again.
- **Log.** Auto lines add `auto_pictures` (number, role, label); still no image data.
- **Eval.** `node scripts/auto-label-eval.mjs <folder> --runs N [--shuffle] [--writer claude|claude-sub|grok|grok-sub|gemini] [--model …]` runs the real writer on local pictures plus `truth.json` (format in the script header) and prints per-run scores and total spend. It makes paid calls: run it on bof-01, with pictures kept outside the repo.

## Change it (2 Dec 2026)

After a write, a "Change it…" box appears under the bar. Haris types what to change in his own words; the writer returns the same prompt with only that change (`change: { prompt, ask }` on the POST). The prompt sent is the box as it is now, so his hand edits are kept. Works in Write, Stylist and Auto, with any writer.

- The bar shows **You asked:** (his first brief) and a **Then:** line per change, plus a **Now:** line listing the sentences that changed and the writer's note.
- Undo steps back one change at a time (the change text goes back in the box to edit); Redo asks again.
- Picture references: the server compares the `@image_N` sequence before and after. If it moved, the result waits behind **Apply change** with a warning (same fail-closed rule as Auto).

Rulings behind it (RULED, Haris, 2 Dec 2026):
- Asked for: "the rpompt, i want to change something or edit the prompt further. how would this workfdlow look? bc rn it says soemthing wrong, sbut says i can 'say if i want' but dont know how to?" Reason: not given.
- On the playback "once a prompt is written, you tell the writer in your own words what to change, and it sends back the same prompt with only that change made, keeping every picture reference exactly where it was": "yes but i also want to see what i initially asked too". Reason: not given.

## Writer menu: free ones only (2 Dec 2026)

RULED (Haris, 2 Dec 2026), choosing between "tidy as recommended", "free ones only" and "only add costs": **"Free ones only"**. Reason: not given (earlier the same night, on paying per image: "why should i pay the £0.10 per image, when i pay for a sub"). Live env: `BOF_PROMPT_HIDDEN_WRITERS=claude,grok`, `BOF_PROMPT_FREE_LABELS=1`. The menu shows Claude Opus 5.5 on his Max plan (default) and Gemini on Antigravity; Grok on his membership is not built yet (it needs his sign-in on bof-01 and a live test); the pay-per-use Grok key stays hidden. Hidden writers' code is kept; clearing the env line and restarting brings them back.

## Auto: clashing pieces (2 Dec 2026)

When the attached pieces clash under the rulebook, Auto still dresses her in every piece exactly as sold and the writer adds one `<clash>` line (what clashes, and the one change that would tie it together). The app shows it as "Styling note: …" with the other advice. It never sets `needs_check`, never holds the result, and Generate is never blocked.

RULED (Haris, 2 Dec 2026): "If I attach pieces at clash auto yes, should put them on her and add a note flagging the class, yeah, that would be good. J just as a comment, but i if I press push then that overrides it." Reason (his, in substance): he wants to know, but his choice of pieces stands.

MEASURED (2 Dec 2026, `scripts/auto-label-eval.mjs`, shuffled): with the `<clash>` instruction, labelling stayed perfect: 7-picture set 21/21 on claude-sub and 21/21 on Gemini (3 runs each) plus 7/7 on claude-sub after the rewording; 4-picture realistic clash (red coat, burgundy sequin trousers, cream fleece) 8/8 on each, none held. Every clash note after the rewording kept all attached pieces and suggested an unattached tie-in (cream trainers and socks, cream bag, gold metal); before it, notes advised splitting the pieces into separate looks, which went against the ruling, hence the "keep every attached piece" wording.

## Not proven yet

Grok's request shape and image support, agy's behaviour on the server, and whether the image tools honour `@image_N` are checked in the live tests, not by these unit tests.

## Deploy notes (bof-01, 1 Dec 2026)

- Run `npm install` before `next build` (adds `@anthropic-ai/sdk`).
- Add `ANTHROPIC_API_KEY` and `XAI_API_KEY` to `~/bof-studio/.env.local` (names only here; values from the Mac's stores).
- Service env: `BOF_AGY_BIN=/home/haris/.local/bin/agy` (agy is not on the service PATH), `BOF_GROK_ENABLED=1`, `BOF_GEMINI_ENABLED=1` (both proven on the test instance 1 Dec).
- Any second (test) instance or build on bof-01 runs with `OOMScoreAdjust=1000` so the kernel kills it before the live Studio.
- A Claude/Grok call that times out keeps its spend hold for the day (the provider may still have billed it).
