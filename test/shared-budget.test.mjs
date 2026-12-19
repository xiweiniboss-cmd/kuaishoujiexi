import './helpers/offline.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../_worker.js';
import { sqliteD1 } from './helpers/d1.mjs';

test('missing shared D1 closes the paid route and releases its local success slot', async t => {
  const input = 'https://www.kuaishou.com/short-video/3xabcdefghijk';
  let paid = 0;
  t.mock.method(Date, 'now', () => Date.parse('2026-12-01T08:00:00+08:00'));
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url) === input) return new Response('', {status:404});
    if (new URL(url).hostname === 'redfox.hk') paid++;
    throw Error('Unregistered external fetch');
  });
  const request = new Request('https://kuaishoujiexi.pages.dev/api/parse?url=' + encodeURIComponent(input), {
    headers:{'CF-Connecting-IP':'192.0.2.10','Idempotency-Key':'offline-test'}
  });
  const env = {PARSE_DB:sqliteD1(), TURNSTILE_DISABLED:'1', REDFOX_API_KEY:'mock',
    REDFOX_SHARED_BUDGET:'1', REDFOX_NETWORK_SECRET:'simulation'};
  const response = await worker.fetch(request,env,{waitUntil(){}});
  assert.equal(response.status,503);
  assert.match((await response.json()).error,/共享上游保护/);
  assert.equal(paid,0);
  assert.equal(env.PARSE_DB.db.prepare('SELECT sum(n) n FROM rate_counter').get().n,0);
});

test('a 503 from shared storage still permits one local success through the free page', async t => {
  const input = 'https://www.kuaishou.com/short-video/3xabcdefghijk';
  const video = 'https://v.kwaicdn.com/example.mp4';
  const unexpected = [];
  t.mock.method(Date, 'now', () => Date.parse('2026-12-01T08:00:00+08:00'));
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url) === input) return new Response(JSON.stringify({srcNoMark:video}));
    if (String(url) === video) return new Response('', {status:404});
    unexpected.push(String(url));
    throw Error('Unregistered external fetch');
  });
  const env = {PARSE_DB:sqliteD1(), TURNSTILE_DISABLED:'1', REDFOX_API_KEY:'mock', REDFOX_SHARED_BUDGET:'1', REDFOX_NETWORK_SECRET:'test'};
  const run = () => worker.fetch(new Request('https://kuaishoujiexi.pages.dev/api/parse?url=' + encodeURIComponent(input),
    {headers:{'CF-Connecting-IP':'192.0.2.10'}}), env, {waitUntil(){}});
  const response = await run();
  assert.equal(response.status,200);
  assert.equal((await response.json()).source,'scrape');
  assert.equal((await run()).status,429);
  assert.deepEqual(unexpected,[]);
  assert.equal(env.PARSE_DB.db.prepare('SELECT sum(n) n FROM rate_counter').get().n,1);
});

test('duplicate paid operation keeps 409 even when a free page is available', async t => {
  const input = 'https://www.kuaishou.com/short-video/3xabcdefghijk';
  const fetches = [];
  t.mock.method(globalThis, 'fetch', async url => {
    fetches.push(String(url));
    if (String(url) !== input) throw Error('Unregistered external fetch');
    return Response.json({srcNoMark:'https://v.kwaicdn.com/example.mp4'});
  });
  const budget = {prepare(sql) {
    return {bind() {return {async first() {
      if (sql.includes('INSERT INTO rf_attempt')) return null;
      if (sql.startsWith('SELECT owner')) return {owner:'earlier-operation'};
      throw Error('Unexpected query');
    }}}};
  }};
  const env = {PARSE_DB:sqliteD1(), REDFOX_BUDGET_DB:budget, REDFOX_SHARED_BUDGET:'1', REDFOX_NETWORK_SECRET:'test',
    TURNSTILE_DISABLED:'1', REDFOX_API_KEY:'mock'};
  const req = new Request('https://kuaishoujiexi.pages.dev/api/parse?url=' + encodeURIComponent(input),
    {headers:{'CF-Connecting-IP':'192.0.2.10','Idempotency-Key':'duplicate'}});
  const response = await worker.fetch(req,env,{waitUntil(){}});
  assert.equal(response.status,409);
  assert.deepEqual(fetches,[]); // Canonical URL: no redirect request and no fallback on 409.
  assert.equal(env.PARSE_DB.db.prepare('SELECT sum(n) n FROM rate_counter').get().n,0);
});
