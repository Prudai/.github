#!/usr/bin/env bash
# Welke commits scant gitleaks? Print de --log-opts op stdout, of "DIR" voor een scan van alleen de boom.
# Gebruik (in de git-werkmap): reeks.sh <event> <base|before> <head|after>
#   pull_request : base..head (alle commits van de PR, ook een secret dat later weer is weggehaald)
#   push         : before..after; bij een nieuwe tak (before = nullen), een force-push (before geen voorouder van
#                  after) of een onbekende before: de laatste $REEKS_TERUGVAL commits tot after (veilige reeks).
#   overig       : DIR (schedule/dispatch: de volle boom; de volle historie doet de nachtscan)
# Kaart b5cfc0ff (Beau 11-12-2026: "op main de commits scannen in plaats van alleen de bestanden").
set -uo pipefail
event="${1:-}" van="${2:-}" tot="${3:-}"
terugval="${REEKS_TERUGVAL:-50}"
is_sha() { [[ "$1" =~ ^[0-9a-f]{40}$ ]]; }
case "$event" in
  pull_request|pull_request_target)
    if is_sha "$van" && is_sha "$tot"; then echo "--no-merges ${van}..${tot}"; else echo "DIR"; fi ;;
  push)
    if ! is_sha "$tot" || ! git cat-file -e "${tot}^{commit}" 2>/dev/null; then echo "DIR"; exit 0; fi
    if is_sha "$van" && [[ "$van" != 0000000000000000000000000000000000000000 ]] &&
       git cat-file -e "${van}^{commit}" 2>/dev/null && git merge-base --is-ancestor "$van" "$tot" 2>/dev/null; then
      echo "--no-merges ${van}..${tot}"
    else
      echo "--no-merges --max-count=${terugval} ${tot}"
    fi ;;
  *) echo "DIR" ;;
esac
