# cmh-uptime

CMH Digital Solutions' uptime check (AD-87 amendment, 30 November 2026). A scheduled GitHub Actions workflow fetches
each address in `targets.json` every 5 minutes, from GitHub's runners and so from outside Cloudflare. When an address
fails two checks in a row, the CMH Ops bot posts a card to the CMH Business > Alerts channel in Teams. When it answers
again, it posts a second card. The repository is public because GitHub-hosted runners are free in public repositories, so the
checks cost none of CMH's Actions minutes.

## What is watched

`targets.json` lists public production addresses only: never staging, the hub or anything behind Cloudflare Access.
The list is public, like this repository.

| Name        | Address                      | Up means                                                                                                        |
| ----------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------- |
| CMH website | `https://cmhdigital.com.au/` | HTTP 503 with "This site is currently unavailable": the holding page shown until the new site is live (ACT-020) |

When the new CMH website is live, delete its `expect` so it must answer 200 (or a redirect). The production portal,
the canary Worker (AD-55) and client sites on the platform are added as each goes live (AD-87; FF-08, FF-09).

To add or change an address, open a pull request that edits `targets.json`:

```json
{ "name": "Client portal", "url": "https://portal.cmhdigital.com.au/sign-in" }
```

Each target needs a `name` and an `https` `url`. A target is up when it answers 2xx or 3xx within 15 seconds;
redirects aren't followed. To expect something else, add `"expect": { "status": 503, "contains": "some text" }`: the
answer must have exactly that status and, when `contains` is given, that text on the page.

## Setting it up

Cards go through the CMH Ops bot (cmh-platform's `workers/ops`; AD-101 as amended 30 November 2026). The workflow
asks GitHub for an OIDC token for the audience `cmh-ops` and posts each card's fields to the `cmh-ops` Worker's one
public route, `POST /uptime` (`CMH_OPS_URL` in the workflow). That route accepts only a token GitHub signed for this
repository's `uptime.yml` running on `main`, so no secret is stored anywhere, here or in Cloudflare. The bot posts
down and recovery cards to CMH Business > Alerts, and the monthly card to Operations.

Nothing to set up here. `cmh-ops` must be deployed with the route (cmh-platform `workers/ops/README.md`). Until it is,
or when run outside GitHub Actions, the checks run and log, and each card that would have gone shows a warning.

## The cards

- **Down: <name>** (red): the address failed two checks in a row, about 5 minutes apart. The card gives its last answer.
- **Back up: <name>** (green): it answers again, and the card says since when it was down (UTC).
- **Uptime checks are running** (in Operations, on the 1st of each month, about 11 am Sydney time): what is watched and whether
  anything is down now.

To test the path to Teams (the OIDC token, `cmh-ops` and the bot), for example after a change to `cmh-ops`: Actions >
Uptime > Run workflow, choose `monthly`, and the card comes to Operations within a few minutes. The default, `check`,
runs the check now; it posts a card only when an address goes down or comes back.

If `cmh-ops` refuses a card, the run fails, GitHub emails whoever last changed the schedule, and the next run tries
the card again.

## If the monthly card doesn't come

GitHub switches off a public repository's scheduled workflows after 60 days without repository activity, and doesn't
say what counts as activity. Every Monday a job turns the workflow back on through GitHub's API, and the monthly card
shows the checks are still running. If a month passes with no card, open Actions > Uptime: if it says the workflow is
disabled, choose Enable workflow, then run it with Run workflow and `monthly` to see the card arrive.

## Limits

- 5 minutes is the shortest schedule GitHub allows, and GitHub may delay or drop scheduled runs when it is busy
  (GitHub docs, "Events that trigger workflows", read 30 November 2026). Two failures in a row therefore means about
  10 minutes before a card.
- State between runs (failures in a row, when an address went down) is a small file in the Actions cache. If the
  cache is lost, an address that is down posts its card again.

## Working on it

`check.mjs` holds the check and `test/check.test.mjs` its tests (`pnpm test`, Node 26). The checks are in
`.github/check.sh`: the scanners CMH's shared CI runs on a repository like this one (actionlint, zizmor, Semgrep,
OSV-Scanner with the licence allowlist, gitleaks, no file over 1 MiB), then install, the tests and Oxfmt, at the
versions the shared checks pinned on 29 November 2026. They are a copy rather than the shared ones because a public
repository can't call a workflow in CMH's private `.github` repository (AD-79). When the shared checks change, change
them here too.

Pull requests run it through `.github/workflows/ci.yml`, with each scanner from the image pinned there. Before you
push, `/cmh-suite:local-ci` (cmh-suite 1.16.0 or later) runs the same script with the scanners on your machine, and
the install, tests and Oxfmt again on Linux. It gives the script no GitHub token, so zizmor's online audits run only
in CI. By hand: `bash .github/check.sh scan`, then `bash .github/check.sh node` with no `GH_TOKEN` set.
