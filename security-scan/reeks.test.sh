#!/usr/bin/env bash
# Test van reeks.sh in een wegwerprepo (eigen tempdir, ruimt zichzelf op).
set -euo pipefail
hier="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
cd "$tmp"; git init -q -b main .; git config user.email t@example.invalid; git config user.name t
for i in 1 2 3; do echo "$i" > f; git add f; git commit -qm "c$i"; done
c1=$(git rev-parse HEAD~2) c3=$(git rev-parse HEAD)
git checkout -q -b zij "$c1"; echo x > g; git add g; git commit -qm zij; zij=$(git rev-parse HEAD); git checkout -q main
nul=0000000000000000000000000000000000000000
fout=0
verwacht() { local uit; uit="$(bash "$hier/reeks.sh" "$1" "$2" "$3")"; if [ "$uit" != "$4" ]; then echo "FAIL $1 $2 $3: '$uit' != '$4'"; fout=1; fi; }
verwacht push "$c1" "$c3" "--no-merges $c1..$c3"
verwacht push "$nul" "$c3" "--no-merges --max-count=50 $c3"
verwacht push "$zij" "$c3" "--no-merges --max-count=50 $c3"        # force-push: before is geen voorouder
verwacht push "1111111111111111111111111111111111111111" "$c3" "--no-merges --max-count=50 $c3"  # onbekende before
verwacht push "$c1" "" "DIR"
verwacht pull_request "$c1" "$c3" "--no-merges $c1..$c3"
verwacht pull_request "" "$c3" "DIR"
verwacht schedule "" "" "DIR"
REEKS_TERUGVAL=5 verwacht push "$nul" "$c3" "--no-merges --max-count=5 $c3"
[ "$fout" = 0 ] && echo "reeks.test: 9/9 ok"
exit "$fout"
