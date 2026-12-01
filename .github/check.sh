#!/usr/bin/env bash
# This repository's checks: the one script that both its CI (workflows/ci.yml) and a partner's machine (the cmh-suite
# local-ci command) run, so the two can't drift apart (Cody, 1 Dec 2026). Every other CMH repository runs the shared
# check.sh in CMH-Digital-Solutions/.github, but this repository is public so that its 5-minute schedule costs no
# Actions minutes, and a public repository can't call a workflow in that private one. So it keeps its own copy of the
# checks that apply to it (Node, no Python, no database), as the shared check.sh ran them at .github v1.27.0 (c992dc2,
# 29 Nov 2026), with the same parts, settings and output. They don't follow a change to the shared checks by
# themselves; AD-79 records the exception.
#
#   GH_TOKEN=... bash .github/check.sh scan    the scanners; the token is for zizmor's online audits
#   bash .github/check.sh node                 install, tests and Oxfmt, which must run without any token
#
# Parts and checks:
#   scan    actionlint, zizmor, Semgrep, OSV-Scanner with the licence allowlist, gitleaks, no file over 1 MiB
#   node    install from the lockfile, the tests (with their coverage floor), Oxfmt
#
# Settings (environment), as the shared check.sh's:
#   CMH_TOOLS           docker (CI: each scanner from the image ci.yml pins) or native (the copy on PATH; default)
#   CMH_TEMP            a scratch folder (default: a new temporary folder)
#   CMH_EVENT, CMH_BASE, CMH_HEAD
#                       the event and a pull request's SHAs, for the commits gitleaks reads. Without an event (a
#                       partner's machine) it reads what a pull request would add: from where HEAD left origin/main.
#   GH_TOKEN            for zizmor's online audits
#   CMH_ZIZMOR_OFFLINE  1 to run zizmor's offline audits only, with no token (local CI gives this script no token)
#   ACTIONLINT_IMAGE, ZIZMOR_IMAGE, SEMGREP_IMAGE, OSV_IMAGE, GITLEAKS_IMAGE   the images, with CMH_TOOLS=docker
#
# Every check runs even when one before it failed; the last line names each failure and the exit status is 1.

set -uo pipefail

CMH_TOOLS="${CMH_TOOLS:-native}"
CMH_TEMP="${CMH_TEMP:-$(mktemp -d)}"
FAILURES="${CMH_TEMP}/cmh-check-failures"
: > "${FAILURES}"

# The Semgrep rules and the licence allowlist, as the shared check.sh pins them at c992dc2.
SEMGREP_RULES_COMMIT=a5ad1714f00c9f7fde980cab0ea1d6dc6d414fd2
LICENCES=MIT,Apache-2.0,BSD-2-Clause,BSD-3-Clause,ISC,0BSD,BlueOak-1.0.0,CC0-1.0,Unlicense,Python-2.0,PSF-2.0

fail() { echo "$1" >> "${FAILURES}"; }
group() { if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::group::$1"; else printf '\n== %s\n' "$1"; fi; }
endgroup() { if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::endgroup::"; fi; }

# tool <name> <image> [args...]: the scanner, from its image (docker) or from PATH (native). Only zizmor sees GH_TOKEN.
tool() {
  local name="$1" image="$2" token=()
  shift 2
  if [ "${CMH_TOOLS}" = docker ]; then
    if [ "${name}" = zizmor ]; then token=(-e GH_TOKEN); fi
    docker run --rm -v "${PWD}:/src" --workdir /src "${token[@]}" "${image}" "$@"
  elif [ "${name}" = zizmor ]; then
    "${name}" "$@"
  else
    env -u GH_TOKEN "${name}" "$@"
  fi
}

# The commits a change adds, as "from to", or nothing: a pull request's from its merge base, a partner's machine's from
# where HEAD left origin/main. A manual run has no range.
commit_range() {
  local from=""
  case "${CMH_EVENT:-}" in
    pull_request) from="$(git merge-base "${CMH_BASE}" "${CMH_HEAD}" 2>/dev/null)" && echo "${from} ${CMH_HEAD}" ;;
    '')
      from="$(git merge-base origin/main HEAD 2>/dev/null)" && [ "${from}" != "$(git rev-parse HEAD)" ] \
        && echo "${from} HEAD" ;;
  esac
}

# --- Scan part ------------------------------------------------------------------------------------------------------

check_actionlint() { tool actionlint "${ACTIONLINT_IMAGE:-}" -color || fail actionlint; }

check_zizmor() {
  local args=(--persona=regular --min-severity=low --no-progress .github/workflows)
  if [ "${CMH_ZIZMOR_OFFLINE:-}" = 1 ]; then
    echo "zizmor's online audits not run: this check.sh was given no token."
    echo "zizmor online audits" >> "${CMH_TEMP}/cmh-check-not-run"
    tool zizmor "${ZIZMOR_IMAGE:-}" --offline "${args[@]}" || fail zizmor
  elif [ -z "${GH_TOKEN:-}" ]; then
    echo "::error::No GH_TOKEN, so zizmor's online audits can't run."
    fail zizmor
  else
    tool zizmor "${ZIZMOR_IMAGE:-}" "${args[@]}" || fail zizmor
  fi
}

# The rule files under javascript/ and typescript/ of semgrep/semgrep-rules at the pinned commit, never the Semgrep
# Registry; nothing is sent to Semgrep. ERROR and WARNING fail.
check_semgrep() {
  local rules="${CMH_TEMP}/semgrep-rules"
  if [ ! -d "${rules}/javascript" ]; then
    rm -rf "${rules}"
    if ! { git init -q "${rules}" \
      && git -C "${rules}" fetch -q --depth 1 --filter=blob:none https://github.com/semgrep/semgrep-rules "${SEMGREP_RULES_COMMIT}" \
      && git -C "${rules}" sparse-checkout set --no-cone '/javascript/**/*.yaml' '/javascript/**/*.yml' \
        '/typescript/**/*.yaml' '/typescript/**/*.yml' \
      && git -C "${rules}" -c advice.detachedHead=false checkout -q FETCH_HEAD; }; then
      echo "::error::Couldn't fetch the Semgrep rules at ${SEMGREP_RULES_COMMIT}."
      fail semgrep; return
    fi
  fi
  local args=(scan --metrics off --error --quiet --severity ERROR --severity WARNING)
  if [ "${CMH_TOOLS}" = docker ]; then
    docker run --rm -v "${PWD}:/src" -v "${rules}:/rules:ro" --workdir /src -e SEMGREP_ENABLE_VERSION_CHECK=0 \
      "${SEMGREP_IMAGE}" semgrep "${args[@]}" --config /rules/javascript --config /rules/typescript || fail semgrep
  else
    SEMGREP_ENABLE_VERSION_CHECK=0 semgrep "${args[@]}" --config "${rules}/javascript" --config "${rules}/typescript" \
      || fail semgrep
  fi
}

check_osv() { tool osv-scanner "${OSV_IMAGE:-}" scan source -r --licenses="${LICENCES}" . || fail osv-scanner; }

# Secrets in the commits the change adds; with no range, the working tree.
check_gitleaks() {
  local range
  range="$(commit_range)"
  if [ -n "${range}" ]; then
    tool gitleaks "${GITLEAKS_IMAGE:-}" git --log-opts="${range% *}..${range#* }" --redact --verbose || fail gitleaks
  else
    tool gitleaks "${GITLEAKS_IMAGE:-}" dir . --redact --verbose || fail gitleaks
  fi
}

check_file_sizes() {
  local big
  big="$(git ls-tree -r -l HEAD | awk '$2 == "blob" && $4 > 1048576 { print $4 " bytes  " $5 }')"
  if [ -n "${big}" ]; then
    echo "::error::Files over 1 MiB belong in R2 or the library, not in Git:"
    echo "${big}"
    fail file-sizes
  fi
}

part_scan() {
  local name
  for name in actionlint zizmor semgrep osv gitleaks file_sizes; do
    group "${name//_/-}"; "check_${name}"; endgroup
  done
}

# --- Node part ------------------------------------------------------------------------------------------------------

part_node() {
  group install
  if ! pnpm install --frozen-lockfile; then endgroup; fail install; return; fi
  endgroup
  group test; pnpm test || fail test; endgroup
  group oxfmt; pnpm run format:check || fail oxfmt; endgroup
}

# --- Run ------------------------------------------------------------------------------------------------------------

parts=("$@")
if [ "${#parts[@]}" -eq 0 ]; then parts=(scan node); fi
for part in "${parts[@]}"; do
  if [ "${part}" != scan ] && { [ -n "${GH_TOKEN:-}" ] || [ -n "${GITHUB_TOKEN:-}" ]; }; then
    echo "::error::The ${part} part runs the repository's code, so it must run without GH_TOKEN or GITHUB_TOKEN set."
    exit 2
  fi
done
for part in "${parts[@]}"; do
  case "${part}" in
    scan) part_scan ;;
    node) part_node ;;
    *) echo "Unknown part: ${part} (scan or node)"; exit 2 ;;
  esac
done

if [ -s "${CMH_TEMP}/cmh-check-not-run" ]; then
  echo "Not run on this machine: $(paste -sd ', ' "${CMH_TEMP}/cmh-check-not-run")"
fi
if [ -s "${FAILURES}" ]; then
  echo "::error::Failed: $(paste -sd ', ' "${FAILURES}")"
  exit 1
fi
echo "Every check passed."
