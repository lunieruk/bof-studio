// Put the routes together: VidLab rows, WaveSpeed rows, the Codex row. One row per real model.

import { makeEntry } from './shape.js';

export const CODEX_KEY = 'codex:gpt-image';

/** GPT Image on Haris's ChatGPT plan, through `codex exec`. */
export function codexEntry() {
  return makeEntry({
    key: CODEX_KEY,
    name: 'GPT Image',
    maker: 'OpenAI',
    route: 'codex',
    kind: 'image',
    modes: ['t2i', 'i2i'],
    priceFrom: 0,
    priceUnit: 'free on the ChatGPT plan',
    description: 'OpenAI GPT Image, run through Codex on the ChatGPT plan. Free, but slower: one picture at a time, with a daily limit.',
    tags: ['Free', 'Text to image', 'Image to image', 'Up to 8 references'],
    example: null,
    params: {
      prompt: { required: true },
      images: { max: 8 },
      aspect_ratio: { values: ['1:1', '9:16', '16:9', '4:3', '3:4', '2:3', '3:2'] },
    },
  });
}

/**
 * `wavespeedRows` is [{ entry, hasMatch }]. A WaveSpeed model that is the same model as a VidLab
 * row is shown once, under VidLab, with the WaveSpeed route listed in `alsoOn`. For an image model
 * where one WaveSpeed model covers every mode the VidLab row has and costs less, the cheaper
 * WaveSpeed route becomes the row and VidLab moves into `alsoOn`. Only image prices (both per
 * image) are compared. Video prices are per second on both routes but WaveSpeed's depends on the
 * resolution and the real price is checked before each run, so they are never compared.
 */
export function mergeCatalogue({ vidlab = [], wavespeedRows = [], falRows = [], codex = null, kieBackups = new Set() }) {
  const byKey = new Map();
  for (const v of vidlab) {
    const row = { ...v, alsoOn: [...v.alsoOn], backups: kieBackups.has(v.key.replace(/^vidlab:/, '')) ? ['kie'] : [] };
    byKey.set(v.key, row);
  }
  const extra = [];
  for (const { entry, hasMatch } of wavespeedRows) {
    if (!hasMatch) { extra.push({ ...entry, backups: [] }); continue; }
    const host = byKey.get(hasMatch.key);
    if (!host) { extra.push({ ...entry, backups: [] }); continue; }
    host.alsoOn.push({ route: 'wavespeed', key: entry.key, priceFrom: entry.priceFrom, mode: entry.modes[0] });
  }
  for (const host of byKey.values()) {
    if (host.kind !== 'image' || host.alsoOn.length === 0) continue;
    const covers = host.alsoOn.filter((a) => host.modes.length === 1 && a.mode === host.modes[0]);
    const cheaper = covers.find((a) => a.priceFrom !== null && host.priceFrom !== null && a.priceFrom < host.priceFrom);
    if (!cheaper) continue;
    host.alsoOn = [{ route: 'vidlab', key: host.key, priceFrom: host.priceFrom, mode: host.modes[0] }, ...host.alsoOn.filter((a) => a !== cheaper)];
    const wsRow = wavespeedRows.find((r) => r.entry.key === cheaper.key).entry;
    host.key = cheaper.key;
    host.params = wsRow.params;
    host.inputs = wsRow.inputs;
    host.legacyEndpoints = [];
    host.route = 'wavespeed';
    host.routeLabel = 'WaveSpeed';
    host.label = `${host.name} · WaveSpeed`;
    host.priceFrom = cheaper.priceFrom;
    host.priceUnit = 'per image';
  }
  // fal rows are always their own rows (see catalogue/fal.js).
  const all = [...byKey.values(), ...extra, ...falRows.map((e) => ({ ...e, backups: [] }))];
  if (codex) all.push({ ...codex, backups: [] });
  return all;
}

export function splitByKind(entries) {
  return {
    image: entries.filter((e) => e.kind === 'image'),
    video: entries.filter((e) => e.kind === 'video'),
  };
}
