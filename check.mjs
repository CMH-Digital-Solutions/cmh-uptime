// CMH's uptime check (AD-87 amendment, 30 Nov 2026): every 5 minutes, from GitHub's runners and so from outside
// Cloudflare, each address in targets.json is fetched. Two failures in a row post a card to the CMH Business > Alerts
// channel in Teams; the first success after that posts a recovery card. State between runs (how many failures in a row,
// and since when an address is down) is a small JSON file the workflow keeps in the Actions cache.
//
//   node check.mjs [--state <file>] [--targets <file>]     check every target (the scheduled run)
//   node check.mjs --monthly [--state <file>] [...]         post the monthly "checks are running" card
//
// The Teams flow's URL is the secret TEAMS_ALERTS_WEBHOOK_URL (the same router flow as the platform's mail Worker,
// AD-89 Q4). Without it the check still runs and logs, and says the card wasn't posted. A card the flow refuses fails
// the run, so GitHub emails the workflow's owner.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

// Two failures in a row before an alert: one failed fetch from a shared runner is too often the runner's own network.
export const FAILURES_BEFORE_ALERT = 2;
const TIMEOUT_MS = 15_000;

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
 */
export function next(target, state, result, now) {
  const s = { failures: state?.failures ?? 0, downSince: state?.downSince ?? null };
  if (result.up) {
    const card = s.downSince
      ? {
          title: `Back up: ${target.name}`,
          severity: 'good',
          facts: [`${target.url} answers again.`, `It was down from ${s.downSince} (UTC).`],
        }
      : null;
    return { state: { failures: 0, downSince: null }, card };
  }
  const failures = s.failures + 1;
  // At two or more, not just two: a card the flow refused leaves downSince unset, so the next failure tries again.
  if (failures >= FAILURES_BEFORE_ALERT && !s.downSince) {
    return {
      state: { failures, downSince: now },
      card: {
        title: `Down: ${target.name}`,
        severity: 'attention',
        facts: [`${target.url} failed ${failures} checks in a row, about 5 minutes apart.`, `Last: ${result.detail}.`],
      },
    };
  }
  return { state: { failures, downSince: s.downSince }, card: null };
}

/** The Teams message for a card: the same Adaptive Card shape the platform's mail Worker posts (AD-89 Q4). */
export function cardMessage(card, at) {
  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          body: [
            { type: 'TextBlock', text: card.title, weight: 'Bolder', size: 'Medium', wrap: true, color: card.severity },
            { type: 'TextBlock', text: `Uptime check · ${at} (UTC)`, isSubtle: true, wrap: true },
            ...card.facts.map((text) => ({ type: 'TextBlock', text, wrap: true, spacing: 'Small' })),
          ],
        },
      },
    ],
  };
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

async function post(card, at, webhook, fetchImpl, log) {
  if (!webhook) {
    log(`::warning::TEAMS_ALERTS_WEBHOOK_URL isn't set, so this card wasn't posted: ${card.title}`);
    return;
  }
  const res = await fetchImpl(webhook, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(cardMessage(card, at)),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`the Teams flow answered ${res.status} for "${card.title}"`);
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
  const at = now().toISOString().slice(0, 16).replace('T', ' ');
  const webhook = env.TEAMS_ALERTS_WEBHOOK_URL || '';

  if (argv.includes('--monthly')) {
    const down = targets.filter((t) => state[t.url]?.downSince);
    await post(
      {
        title: 'Uptime checks are running',
        severity: down.length ? 'warning' : 'good',
        facts: [
          `Watching ${targets.length} address${targets.length === 1 ? '' : 'es'} every 5 minutes: ${targets.map((t) => t.name).join(', ') || 'none yet'}.`,
          down.length ? `Down now: ${down.map((t) => t.name).join(', ')}.` : 'All are up.',
          'If this card doesn’t come next month, the checks have stopped: see the cmh-uptime README.',
        ],
      },
      at,
      webhook,
      fetchImpl,
      log,
    );
    return 0;
  }

  const nextState = {};
  let failed = false;
  for (const target of targets) {
    const result = await probe(target, fetchImpl);
    const step = next(target, state[target.url], result, now().toISOString());
    nextState[target.url] = step.state;
    log(`${result.up ? 'up' : 'DOWN'}  ${target.name} (${target.url}): ${result.detail}`);
    if (step.card) {
      try {
        await post(step.card, at, webhook, fetchImpl, log);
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
