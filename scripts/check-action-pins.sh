#!/usr/bin/env bash
set -euo pipefail

# Structural checks on the action pins in .github/workflows/*.yml.
#
# Every workflow pin here was a fabricated SHA that GitHub could not resolve, so
# each of those workflows died at "Prepare all required actions" without running
# a single step. Nine of thirteen workflows were affected and the only reason
# anything looked healthy is that `ci.yml` had been reduced to a placeholder
# that always passes.
#
# This check cannot tell you whether a SHA *exists* — that needs the network —
# but it catches the two shapes that fabricated pins reliably take, both of
# which were present here:
#
#   1. a pin that is not exactly 40 hex characters (one was 41, so no real
#      commit could ever have matched it), and
#   2. one SHA shared by several different actions (five different actions all
#      pointed at the same placeholder), which is impossible for genuine
#      releases, since each action has its own commit history.
#
# Together those two catch a copy-pasted or synthetic pin without needing an API
# token, and cost nothing to run.

status=0

# ---------------------------------------------------------------- 1. length
malformed="$(
  grep -rhoE 'uses: [^ ]+@[0-9a-fA-F]+' .github/workflows/*.yml |
    while IFS= read -r ref; do
      sha="${ref##*@}"
      if [[ ! "$sha" =~ ^[0-9a-f]{40}$ ]]; then
        printf '%s  (%d characters, expected 40)\n' "$ref" "${#sha}"
      fi
    done
)"

if [[ -n "$malformed" ]]; then
  echo "Action pins that are not valid 40-character commit SHAs:" >&2
  echo "$malformed" >&2
  echo >&2
  echo "A SHA that is not exactly 40 hex characters cannot match any commit," >&2
  echo "so the workflow fails before running a step." >&2
  status=1
fi

# ------------------------------------------------------- 2. shared SHA pins
# `sort -u` collapses repeated uses of the *same* action, which is normal and
# fine. A SHA shared by actions in the same repository (e.g. the three
# github/codeql-action/* actions) is also legitimate: they are one commit.
# Only the same SHA used across *different* repositories indicates a copied
# placeholder pin, so group by (sha, owner/repo).
shared="$(
  grep -rhoE 'uses: [A-Za-z0-9_./-]+@[0-9a-f]{40}' .github/workflows/*.yml |
    sed -E 's/^uses: //' |
    awk -F'@' '{ split($1, p, "/"); print $2, p[1] "/" p[2], $1 }' |
    sort -u |
    awk '
      $1 != sha {
        if (sha != "" && repos > 1) printf "%s%s\n", report, ""
        sha = $1; delete seen; repos = 0; report = ""
      }
      !seen[$2]++ { repos++ }
      { report = report "  " $3 "\n" }
      END { if (sha != "" && repos > 1) printf "%s%s", report, "" }
    '
)"

if [[ -n "$shared" ]]; then
  echo >&2
  echo "One commit SHA pinned to more than one action:" >&2
  echo "$shared" >&2
  echo >&2
  echo "Distinct actions have distinct histories, so a shared SHA means the" >&2
  echo "pin was copied rather than resolved. At least one of these is wrong." >&2
  status=1
fi

# ------------------------------------------- 3. mutable tag/branch references
# The first two checks only inspect hex-looking refs, so `uses: foo@v4` used to
# pass silently while still allowing upstream code to change under us. Local
# (`./...`) actions and `docker://` refs are intentionally out of scope.
mutable="$(
  grep -rhoE 'uses: [^ ]+@[^ ]+' .github/workflows/*.yml |
    sed -E 's/^uses: //' |
    while IFS= read -r ref; do
      [[ "$ref" == ./* || "$ref" == docker://* ]] && continue
      sha="${ref##*@}"
      [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || printf '%s\n' "$ref"
    done | sort -u
)"

if [[ -n "$mutable" ]]; then
  echo >&2
  echo "Mutable action references (pin these to immutable commit SHAs):" >&2
  echo "$mutable" >&2
  echo >&2
  echo "A version tag or branch can be moved upstream. Resolve it with:" >&2
  echo "  gh api repos/<owner>/<repo>/git/ref/tags/<version>" >&2
  status=1
fi

if [[ "$status" -ne 0 ]]; then
  echo >&2
  echo "Resolve each pin with:" >&2
  echo "  gh api repos/<owner>/<repo>/git/ref/tags/<version>" >&2
  echo "and use the 'object.sha' of the tag (dereference annotated tags)." >&2
  exit "$status"
fi

echo "All remote action pins are immutable 40-character SHAs, each pinned to a single action."
