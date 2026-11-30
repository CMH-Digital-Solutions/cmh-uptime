// check.mjs's rules: when a card goes, what it says, how it reaches the CMH Ops bot (cmh-ops' /uptime, with a GitHub
// OIDC token), and that a card cmh-ops refused is tried again. Fakes stand in for the network; the state file is real,
// in a temporary folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AUDIENCE, main, next, oidcToken, parseTargets, probe } from '../check.mjs';

const SITE = { name: 'CMH website', url: 'https://cmhdigital.com.au/' };
const DOWN = { up: false, detail: 'HTTP 503' };
const UP = { up: true, detail: 'HTTP 200' };

test('parseTargets takes named https addresses, each once', () => {
  assert.deepEqual(parseTargets(JSON.stringify([{ name: ' CMH website ', url: SITE.url }])), [SITE]);
  assert.deepEqual(parseTargets('[]'), []);
  assert.throws(() => parseTargets('{}'), /a list/);
  assert.throws(() => parseTargets('[{"url":"https://a.example"}]'), /needs a name/);
  assert.throws(() => parseTargets('[{"name":"x","url":"http://a.example"}]'), /https address/);
  assert.throws(
    () => parseTargets('[{"name":"x","url":"https://a.example"},{"name":"y","url":"https://a.example"}]'),
    /twice/,
  );
});

test('a target can expect another status, and text on the page', async () => {
  const holding = { name: 'CMH website', url: SITE.url, expect: { status: 503, contains: 'currently unavailable' } };
  assert.deepEqual(parseTargets(JSON.stringify([holding])), [holding]);
  assert.throws(() => parseTargets(JSON.stringify([{ ...holding, expect: { status: 'ok' } }])), /expect.status/);
  assert.throws(
    () => parseTargets(JSON.stringify([{ ...holding, expect: { status: 503, contains: '' } }])),
    /expect.contains/,
  );
  const page = (status, body) => async () => new Response(body, { status });
  assert.deepEqual(await probe(holding, page(503, '<h1>This site is currently unavailable.</h1>')), {
    up: true,
    detail: 'HTTP 503',
  });
  assert.deepEqual(await probe(holding, page(503, 'Error 1101: Worker threw exception')), {
    up: false,
    detail: 'HTTP 503, but the page no longer says "currently unavailable"',
  });
  assert.deepEqual(await probe(holding, page(200, 'new site')), {
    up: false,
    detail: 'HTTP 200, not the 503 it should answer',
  });
  assert.deepEqual(await probe({ ...holding, expect: { status: 503 } }, page(503, 'x')), {
    up: true,
    detail: 'HTTP 503',
  });
});

test('one failure is quiet; the second in a row posts a down card; later failures are quiet', () => {
  const one = next(SITE, undefined, DOWN, 't1');
  assert.deepEqual(one, { state: { failures: 1, downSince: null }, card: null });
  const two = next(SITE, one.state, DOWN, 't2');
  assert.deepEqual(two.state, { failures: 2, downSince: 't2' });
  assert.equal(two.card.kind, 'down');
  assert.equal(two.card.title, 'Down: CMH website');
  assert.equal(two.card.severity, 'attention');
  assert.match(two.card.facts.join(' '), /failed 2 checks in a row[\s\S]*Last: HTTP 503/);
  const three = next(SITE, two.state, DOWN, 't3');
  assert.deepEqual(three, { state: { failures: 3, downSince: 't2' }, card: null });
});

test('a success after an alert posts a recovery card; a success after a blip posts nothing', () => {
  const back = next(SITE, { failures: 4, downSince: '2026-11-30T05:00:00.000Z' }, UP, 't');
  assert.deepEqual(back.state, { failures: 0, downSince: null });
  assert.equal(back.card.kind, 'up');
  assert.equal(back.card.title, 'Back up: CMH website');
  assert.equal(back.card.severity, 'good');
  assert.match(back.card.facts.join(' '), /down from 2026-11-30T05:00:00.000Z/);
  assert.deepEqual(next(SITE, { failures: 1, downSince: null }, UP, 't'), {
    state: { failures: 0, downSince: null },
    card: null,
  });
});

test('oidcToken asks GitHub for a token for cmh-ops, and is null outside GitHub Actions', async () => {
  const asked = [];
  const fetchImpl = async (url, init) => {
    asked.push([String(url), init.headers.authorization]);
    return Response.json({ value: 'oidc-token' });
  };
  const env = {
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.example/req?api-version=2',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'rt',
  };
  assert.equal(await oidcToken(env, fetchImpl), 'oidc-token');
  assert.deepEqual(asked, [[`https://token.example/req?api-version=2&audience=${AUDIENCE}`, 'bearer rt']]);
  assert.equal(await oidcToken({}, fetchImpl), null);
  await assert.rejects(
    oidcToken(env, async () => new Response(null, { status: 403 })),
    /no OIDC token \(403\)/,
  );
  await assert.rejects(
    oidcToken(env, async () => Response.json({})),
    /no OIDC token/,
  );
});

test('probe: up on 2xx or 3xx, down on 4xx, 5xx, a timeout or a network error, without following redirects', async () => {
  const answer = (status) => async (url, init) => {
    assert.equal(init.redirect, 'manual');
    return new Response(null, { status });
  };
  assert.deepEqual(await probe(SITE, answer(200)), { up: true, detail: 'HTTP 200' });
  assert.deepEqual(await probe(SITE, answer(301)), { up: true, detail: 'HTTP 301' });
  assert.deepEqual(await probe(SITE, answer(503)), { up: false, detail: 'HTTP 503' });
  const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
  assert.deepEqual(await probe(SITE, async () => Promise.reject(timeout)), {
    up: false,
    detail: 'no answer within 15 seconds',
  });
  assert.deepEqual(await probe(SITE, async () => Promise.reject(new TypeError('fetch failed'))), {
    up: false,
    detail: 'TypeError: fetch failed',
  });
});

const OPS = 'https://cmh-ops.example/uptime';
const TOKENS = { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.example/req', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'rt' };

/** main() in a temporary folder: the site answers `status`, cmh-ops answers `ops`; `env` is what the job sets. */
async function run(argv, { status = 200, ops = 204, state, env = { CMH_OPS_URL: OPS, ...TOKENS } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cmh-uptime-test-'));
  const posts = [];
  const lines = [];
  try {
    writeFileSync(join(dir, 'targets.json'), JSON.stringify([SITE]));
    if (state) writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
    const code = await main([...argv, '--state', join(dir, 'state.json'), '--targets', join(dir, 'targets.json')], {
      env,
      now: () => new Date('2026-11-30T05:00:00Z'),
      log: (l) => lines.push(l),
      fetchImpl: async (url, init) => {
        if (url === SITE.url) return new Response(null, { status });
        if (String(url).startsWith('https://token.example/')) return Response.json({ value: 'oidc-token' });
        assert.equal(url, OPS);
        assert.equal(init.headers.authorization, 'Bearer oidc-token');
        posts.push(JSON.parse(init.body));
        return new Response(null, { status: ops });
      },
    });
    const file = join(dir, 'state.json');
    return { code, posts, lines, state: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('main posts the down card on the second failure and keeps state for the next run', async () => {
  const first = await run([], { status: 503 });
  assert.equal(first.code, 0);
  assert.equal(first.posts.length, 0);
  const second = await run([], { status: 503, state: first.state });
  assert.equal(second.posts.length, 1);
  assert.deepEqual(second.posts[0], {
    kind: 'down',
    alert: {
      title: 'Down: CMH website',
      severity: 'attention',
      at: '2026-11-30T05:00:00.000Z',
      facts: ['https://cmhdigital.com.au/ failed 2 checks in a row, about 5 minutes apart.', 'Last: HTTP 503.'],
    },
  });
  assert.equal(second.state[SITE.url].downSince, '2026-11-30T05:00:00.000Z');
});

test('a card cmh-ops refuses fails the run and is owed: the next run tries again', async () => {
  const refused = await run([], { status: 503, ops: 502, state: { [SITE.url]: { failures: 1, downSince: null } } });
  assert.equal(refused.code, 1, 'GitHub then emails the workflow’s owner');
  assert.match(refused.lines.join('\n'), /::error::cmh-ops answered 502/);
  assert.deepEqual(refused.state[SITE.url], { failures: 2, downSince: null });
  const retried = await run([], { status: 503, state: refused.state });
  assert.equal(retried.posts.length, 1);

  const recoveryRefused = await run([], { ops: 401, state: { [SITE.url]: { failures: 3, downSince: 't0' } } });
  assert.deepEqual(recoveryRefused.state[SITE.url], { failures: 0, downSince: 't0' });
  assert.equal((await run([], { state: recoveryRefused.state })).posts.length, 1, 'the recovery card goes next time');
});

test('outside GitHub Actions (no OIDC token) or with no CMH_OPS_URL, the run still checks and says no card went', async () => {
  for (const env of [{ CMH_OPS_URL: OPS }, TOKENS]) {
    const r = await run([], { status: 503, env, state: { [SITE.url]: { failures: 1, downSince: null } } });
    assert.equal(r.code, 0);
    assert.equal(r.posts.length, 0);
    assert.match(r.lines.join('\n'), /::warning::No CMH_OPS_URL or OIDC token/);
  }
});

test('the monthly card says what is watched and what is down', async () => {
  const ok = await run(['--monthly']);
  assert.equal(ok.posts.length, 1);
  assert.equal(ok.posts[0].kind, 'running');
  assert.equal(ok.posts[0].alert.title, 'Uptime checks are running');
  assert.equal(ok.posts[0].alert.severity, 'good');
  assert.match(ok.posts[0].alert.facts.join(' '), /Watching 1 address every 5 minutes: CMH website[\s\S]*All are up/);
  const down = await run(['--monthly'], { state: { [SITE.url]: { failures: 5, downSince: 't' } } });
  assert.equal(down.posts[0].alert.severity, 'warning');
  assert.match(down.posts[0].alert.facts.join(' '), /Down now: CMH website/);
});

test('run as a program: an empty list checks nothing and passes; a broken list fails and says why', async () => {
  const { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'cmh-uptime-cli-'));
  try {
    const script = join(import.meta.dirname, '..', 'check.mjs');
    writeFileSync(join(dir, 'empty.json'), '[]');
    writeFileSync(join(dir, 'broken.json'), '[{"name":"x","url":"http://plain.example"}]');
    const env = { ...process.env, CMH_OPS_URL: '' };
    const ok = spawnSync(
      process.execPath,
      [script, '--targets', join(dir, 'empty.json'), '--state', join(dir, 's', 'state.json')],
      {
        encoding: 'utf8',
        env,
      },
    );
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(readFileSync(join(dir, 's', 'state.json'), 'utf8'), '{}\n');
    const bad = spawnSync(
      process.execPath,
      [script, '--targets', join(dir, 'broken.json'), '--state', join(dir, 'x.json')],
      {
        encoding: 'utf8',
        env,
      },
    );
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /::error::x: the url must be an https address/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
