// CMH's backup uptime check (AD-87 amendments, 30 Nov and 1 Dec 2026). The main check runs every minute in the cmh-ops
// Worker on Cloudflare (cmh-platform workers/ops). This one runs every 5 minutes at best, from GitHub's runners and so
// from outside Cloudflare, and watches that one:
//
// - It reads cmh-ops' GET /uptime/status. If the main check hasn't finished a run in STALE_MINUTES, it posts "Down:
//   Cloudflare uptime check" to the CMH Business > Alerts channel in Teams, and "Back up" when it runs again.
// - It fetches each address in targets.json. While the main check is running it stays quiet about them: the main check
//   has posted already. While the main check has stopped, two failures in a row post a card, and the first success
//   after that posts a recovery card.
//
// State between runs (how many failures in a row, and since when something is down) is a small JSON file the workflow
// keeps in the Actions cache.
//
//   node check.mjs [--state <file>] [--targets <file>]     check every target (the scheduled run)
//   node check.mjs --monthly [--state <file>] [...]         post the monthly "checks are running" card
//
// Cards go through the CMH Ops bot (AD-101 as amended 30 Nov 2026): the check posts each card's fields to the
// cmh-ops Worker's POST /uptime (CMH_OPS_URL) with a GitHub Actions OIDC token, which proves the request is this
// repository's uptime workflow running on main; no secret is stored. The bot posts down and recovery cards to Alerts
// and the monthly card to Operations. Without a token or the URL (run outside GitHub Actions) the check still runs and
// logs, and says the card wasn't posted. A card cmh-ops refuses fails the run, so GitHub emails the workflow's owner.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

// Two failures in a row before an alert: one failed fetch from a shared runner is too often the runner's own network.
export const FAILURES_BEFORE_ALERT = 2;
// The main check runs every minute; a last run older than this means it has stopped.
export const STALE_MINUTES = 5;
// The main check, as a target: its state key and the text of its cards.
export const MAIN_CHECK = { name: 'Cloudflare uptime check', url: 'The every-minute check in cmh-ops' };
const TIMEOUT_MS = 15_000;
/** The audience cmh-ops accepts (workers/ops/src/alerts.ts, UPTIME_AUDIENCE). */
export const AUDIENCE = 'cmh-ops';

/**
 * The targets: [{ name, url, expect? }], each an https address. Without `expect`, a target is up when it answers 2xx or
 * 3xx. With it, up means answering exactly `expect.status`, and, when `expect.contains` is given, a page containing that
 * text: for a site that is deliberately showing a holding page (cmhdigital.com.au's 503 "This site is currently
 * unavailable" until the new site is live; Cody, 30 Nov 2026), so the check still notices Cloudflare or the Worker failing.
 * Throws with what is wrong.
 */
export function parseTargets(text) {
  const list = JSON.parse(text);
  if (!Array.isArray(list)) throw new Error('targets.json must be a list');
  const names = new Set();
  for (const t of list) {
    if (typeof t?.name !== 'string' || !t.name.trim()) throw new Error('each target needs a name');
    if (typeof t.url !== 'string' || !/^https:\/\/[^\s/]+\.[^\s]+$/.test(t.url))
      throw new Error(`${t.name}: the url must be an https address`);
    if (names.has(t.url)) throw new Error(`${t.url} is listed twice`);
    names.add(t.url);
    if (t.expect !== undefined) {
      const { status, contains } = t.expect ?? {};
      if (!Number.isInteger(status) || status < 100 || status > 599)
        throw new Error(`${t.name}: expect.status must be an HTTP status`);
      if (contains !== undefined && (typeof contains !== 'string' || !contains))
        throw new Error(`${t.name}: expect.contains must be some text`);
    }
  }
  return list.map((t) => ({ name: t.name.trim(), url: t.url, ...(t.expect ? { expect: t.expect } : {}) }));
}

/**
 * One target's next state and the card it needs, if any, from its last state and this run's result.
 * state: { failures, downSince } (downSince is set once its alert went). result: { up, detail }. now: ISO time.
 * threshold: failures in a row before the down card.
 */
export function next(target, state, result, now, threshold = FAILURES_BEFORE_ALERT) {
  const s = { failures: state?.failures ?? 0, downSince: state?.downSince ?? null };
  if (result.up) {
    const card = s.downSince
      ? {
          kind: 'up',
          title: `Back up: ${target.name}`,
          severity: 'good',
          facts: [`${target.url} answers again.`, `It was down from ${s.downSince} (UTC).`],
        }
      : null;
    return { state: { failures: 0, downSince: null }, card };
  }
  const failures = s.failures + 1;
  // At two or more, not just two: a card the flow refused leaves downSince unset, so the next failure tries again.
  if (failures >= threshold && !s.downSince) {
    return {
      state: { failures, downSince: now },
      card: {
        kind: 'down',
        title: `Down: ${target.name}`,
        severity: 'attention',
        facts: [
          `${target.url} failed ${failures} check${failures === 1 ? '' : 's'} in a row, about 5 minutes apart.`,
          `Last: ${result.detail}.`,
        ],
      },
    };
  }
  return { state: { failures, downSince: s.downSince }, card: null };
}

/** Fetches one target: up when it answers 2xx or 3xx within 15 seconds. */
export async function probe(target, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(target.url, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'user-agent': 'cmh-uptime (+https://github.com/CMH-Digital-Solutions/cmh-uptime)' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const detail = `HTTP ${res.status}`;
    const expect = target.expect;
    if (!expect) {
      await res.body?.cancel();
      return { up: res.status < 400, detail };
    }
    if (res.status !== expect.status) {
      await res.body?.cancel();
      return { up: false, detail: `${detail}, not the ${expect.status} it should answer` };
    }
    if (expect.contains === undefined) {
      await res.body?.cancel();
      return { up: true, detail };
    }
    // The page is small; a holding page that lost its text is as wrong as an error.
    const text = (await res.text()).slice(0, 262144);
    return text.includes(expect.contains)
      ? { up: true, detail }
      : { up: false, detail: `${detail}, but the page no longer says "${expect.contains}"` };
  } catch (e) {
    return {
      up: false,
      detail: e?.name === 'TimeoutError' ? 'no answer within 15 seconds' : `${e?.name ?? 'error'}: ${e?.message ?? e}`,
    };
  }
}

/**
 * A GitHub Actions OIDC token for cmh-ops, from the runner's token service (ACTIONS_ID_TOKEN_REQUEST_URL and _TOKEN,
 * which GitHub sets for a job with `id-token: write`), or null outside GitHub Actions. GitHub docs, "OpenID Connect",
 * read 30 Nov 2026.
 */
export async function oidcToken(env, fetchImpl = fetch) {
  const url = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const bearer = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !bearer) return null;
  const u = new URL(url);
  u.searchParams.set('audience', AUDIENCE);
  const res = await fetchImpl(u, {
    headers: { authorization: `bearer ${bearer}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GitHub gave no OIDC token (${res.status})`);
  const { value } = await res.json();
  if (typeof value !== 'string' || !value) throw new Error('GitHub gave no OIDC token');
  return value;
}

/**
 * The main check's state, from cmh-ops' GET /uptime/status with this workflow's OIDC token: up when its last run
 * finished under STALE_MINUTES ago. Null when it can't be asked (no CMH_OPS_URL or token: run outside GitHub Actions).
 */
export async function mainCheck(ctx) {
  const { opsUrl, env, fetchImpl, now } = ctx;
  const token = opsUrl ? await oidcToken(env, fetchImpl) : null;
  if (!opsUrl || !token) return null;
  try {
    const res = await fetchImpl(`${opsUrl}/status`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return { up: false, detail: `cmh-ops answered HTTP ${res.status}` };
    const status = await res.json();
    const last = Date.parse(status?.lastRun ?? '');
    if (Number.isNaN(last)) return { up: false, detail: 'it has never finished a run', status };
    const minutes = Math.floor((now().getTime() - last) / 60_000);
    return minutes < STALE_MINUTES
      ? { up: true, detail: `last ran ${minutes} minute${minutes === 1 ? '' : 's'} ago`, status }
      : { up: false, detail: `it last finished a run ${minutes} minutes ago, at ${status.lastRun} (UTC)`, status };
  } catch (e) {
    return { up: false, detail: `cmh-ops didn't answer (${e?.name ?? 'error'}: ${e?.message ?? e})` };
  }
}

/** Posts a card's fields to cmh-ops; the bot builds and posts the card. Throws when cmh-ops refuses it. */
async function post(card, ctx) {
  const { opsUrl, env, fetchImpl, log, now } = ctx;
  const token = opsUrl ? await oidcToken(env, fetchImpl) : null;
  if (!opsUrl || !token) {
    log(
      `::warning::No CMH_OPS_URL or OIDC token (run outside GitHub Actions?), so this card wasn't posted: ${card.title}`,
    );
    return;
  }
  const res = await fetchImpl(opsUrl, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      kind: card.kind,
      alert: { title: card.title, severity: card.severity, at: now().toISOString(), facts: card.facts },
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status !== 204) throw new Error(`cmh-ops answered ${res.status} for "${card.title}"`);
  log(`posted: ${card.title}`);
}

/** The whole run. Returns the exit status. */
export async function main(
  argv,
  { env = process.env, fetchImpl = fetch, now = () => new Date(), log = console.log } = {},
) {
  const arg = (flag, fallback) => {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
  };
  const stateFile = arg('--state', 'state/state.json');
  const targets = parseTargets(readFileSync(arg('--targets', 'targets.json'), 'utf8'));
  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
  const ctx = { opsUrl: env.CMH_OPS_URL || '', env, fetchImpl, log, now };

  const main = await mainCheck(ctx);

  if (argv.includes('--monthly')) {
    const down = targets.filter((t) => state[t.url]?.downSince);
    const s = main?.status;
    await post(
      {
        kind: 'running',
        title: 'Uptime checks are running',
        severity: down.length || !main?.up ? 'warning' : 'good',
        facts: [
          main?.up
            ? `The every-minute check on Cloudflare is running: it ${main.detail}, checking ${s.checked} address${s.checked === 1 ? '' : 'es'}, ${s.down} down now.`
            : `The every-minute check on Cloudflare is NOT running: ${main?.detail ?? 'it could not be asked'}. See the cmh-ops README.`,
          `This backup, from GitHub, checks ${targets.length} address${targets.length === 1 ? '' : 'es'} every 5 minutes at best: ${targets.map((t) => t.name).join(', ') || 'none yet'}.`,
          down.length
            ? `Down now, seen from GitHub: ${down.map((t) => t.name).join(', ')}.`
            : 'All are up, seen from GitHub.',
          'If this card doesn’t come next month, the backup has stopped: see the cmh-uptime README.',
        ],
      },
      ctx,
    );
    return 0;
  }

  const nextState = {};
  let failed = false;
  // The main check first. Its staleness is already minutes long, so one stale reading is enough for its card.
  const checks = main ? [{ target: MAIN_CHECK, result: main, threshold: 1 }] : [];
  for (const target of targets) checks.push({ target, result: await probe(target, fetchImpl) });
  for (const { target, result, threshold } of checks) {
    const step = next(target, state[target.url], result, now().toISOString(), threshold);
    nextState[target.url] = step.state;
    log(`${result.up ? 'up' : 'DOWN'}  ${target.name} (${target.url}): ${result.detail}`);
    if (step.card?.kind === 'down' && target === MAIN_CHECK)
      step.card.facts.push(
        'Until it runs again, this backup posts cards for CMH’s own addresses, every 5 minutes at best. Client sites aren’t checked.',
      );
    // While the main check runs it has posted this already; the card stays owed here in case the main check stops.
    if (step.card?.kind === 'down' && target !== MAIN_CHECK && main?.up) {
      nextState[target.url] = { failures: step.state.failures, downSince: null };
      log('  not posted: the every-minute check is running and posts its own card');
      continue;
    }
    if (step.card) {
      try {
        await post(step.card, ctx);
      } catch (e) {
        log(`::error::${e.message}`);
        failed = true;
        // Not told yet: keep the card owed, so the next run posts it (a down card) or posts it again (a recovery).
        nextState[target.url] = result.up
          ? { failures: 0, downSince: state[target.url]?.downSince ?? null }
          : { failures: step.state.failures, downSince: null };
      }
    }
  }
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, `${JSON.stringify(nextState, null, 2)}\n`);
  return failed ? 1 : 0;
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('/check.mjs')) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      console.error(`::error::${e.message}`);
      process.exitCode = 1;
    },
  );
}
