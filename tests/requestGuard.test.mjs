import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { guardPost } from '../lib/bof/request-guard.js';

const h = (o) => new Headers(o);

test('cross-site and same-site POSTs are refused with 403, even before the body is read', () => {
  for (const site of ['cross-site', 'same-site']) {
    const r = guardPost(h({ 'sec-fetch-site': site, 'content-type': 'application/json' }), { json: true });
    assert.equal(r.status, 403, site);
    assert.match(r.detail, /another site/);
  }
  assert.equal(guardPost(h({ 'sec-fetch-site': 'cross-site' })).status, 403, 'also for non-generation POSTs (upload)');
});

test('the studio\'s own same-origin fetch passes, and so do typed addresses and non-browser callers', () => {
  assert.equal(guardPost(h({ 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }), { json: true }), null);
  assert.equal(guardPost(h({ 'sec-fetch-site': 'none', 'content-type': 'application/json' }), { json: true }), null);
  assert.equal(guardPost(h({ 'content-type': 'application/json; charset=utf-8' }), { json: true }), null);
  assert.equal(guardPost({ 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }, { json: true }), null, 'plain-object headers too');
});

test('generation POSTs must be application/json: a form post, text or no type is 415', () => {
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', undefined]) {
    const r = guardPost(h(type ? { 'sec-fetch-site': 'same-origin', 'content-type': type } : { 'sec-fetch-site': 'same-origin' }), { json: true });
    assert.equal(r.status, 415, String(type));
  }
  // The upload route is multipart: only the cross-site check applies to it.
  assert.equal(guardPost(h({ 'sec-fetch-site': 'same-origin', 'content-type': 'multipart/form-data; boundary=x' })), null);
});

test('the generation route calls the guard on every POST, and the studio sends JSON on same-origin fetches', () => {
  const route = readFileSync(new URL('../app/api/api/v1/[[...path]]/route.js', import.meta.url), 'utf8');
  const post = route.slice(route.indexOf('export async function POST'));
  assert.ok(post.indexOf('guardPost(request.headers)') > 0 && post.indexOf('guardPost(request.headers)') < post.indexOf('await pathOf'), 'guard is the first thing POST does');
  assert.ok(post.indexOf('guardPost(request.headers, { json: true })') < post.indexOf('submit(path, payload)'), 'JSON check comes before the spend');
  const client = readFileSync(new URL('../packages/studio/src/muapi.js', import.meta.url), 'utf8');
  assert.match(client.slice(client.indexOf('async function submitAndPoll')), /method: 'POST',\s*headers: \{ 'Content-Type': 'application\/json'/);
});
