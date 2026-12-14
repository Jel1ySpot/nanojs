#!/usr/bin/env bash
# Real public GitHub Actions provenance with a reusable signer, from cli/cli.
set -euo pipefail
export PATH="$PWD/target/${PROFILE:-debug}:$PATH"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
base=https://raw.githubusercontent.com/cli/cli/850c8d1c6f400eb0a37e24e90ab64100b6cb12e7/pkg/cmd/attestation/test/data
for f in reusable-workflow-artifact reusable-workflow-attestation.sigstore.json; do
    if [[ -n ${NJX_FIXTURES:-} ]]; then cp "$NJX_FIXTURES/$f" .; else curl -fsSL "$base/$f" -o "$f"; fi
done
sha256sum -c <<'HASHES'
49a3aa6075e0f49f82843e74b5baa614ad2a588e6675612bf108a0a008c5ac25  reusable-workflow-artifact
88e35c3496fc9b9bd29629b69271bd32738e170f0d85a12d67da0c72c743f3bd  reusable-workflow-attestation.sigstore.json
HASHES
export NJX_CACHE_DIR="$tmp/cache"
file=reusable-workflow-artifact
bundle=reusable-workflow-attestation.sigstore.json
repo=malancas/attest-demo
commit=95baf27389e83e6a5c48f42e190d48d7abcea19e
workflow=github/artifact-attestations-workflows/.github/workflows/attest.yml
test "$(njx verify "$file" "$bundle" "$repo" "$commit" "$workflow")" = 2024-05-24T19:14:24Z
reject_proof() {
    if njx verify "$@" 2>err; then echo "unexpected success" >&2; exit 1; fi
    grep -q Sigstore err
}
reject_proof "$file" "$bundle" "$repo" "0000000000000000000000000000000000000000" "$workflow"
reject_proof "$file" "$bundle" "$repo" "$commit" "wrong/repo/.github/workflows/attest.yml"
reject_proof "$file" "$bundle" wrong/repo "$commit" "$workflow"
python3 - "$bundle" <<'PY'
import json, sys
doc = json.load(open(sys.argv[1]))
doc['verificationMaterial']['tlogEntries'][0]['inclusionProof']['hashes'][0] = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
json.dump(doc, open('invalid.json','w'))
PY
reject_proof "$file" invalid.json "$repo" "$commit" "$workflow"
echo bad >> "$file"
reject_proof "$file" "$bundle" "$repo" "$commit" "$workflow"
echo 'njx provenance passed'
