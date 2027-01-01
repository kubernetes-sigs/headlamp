#!/bin/sh
# Copyright 2025 The Kubernetes Authors
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
FETCH="$SCRIPT_DIR/fetch-plugins.sh"
WORKDIR=$(mktemp -d)
trap 'rm -rf "$WORKDIR"' EXIT

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

pass() {
  echo "ok $1"
}

file_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

make_plugin_archive() {
  plugin_root=$1
  mkdir -p "$plugin_root/example-plugin"
  printf 'console.log("ok")\n' >"$plugin_root/example-plugin/main.js"
  printf '{"name":"example-plugin"}\n' >"$plugin_root/example-plugin/package.json"
  tar -czf "$plugin_root/example-plugin.tgz" -C "$plugin_root" example-plugin
}

archive_dir=$WORKDIR/src
make_plugin_archive "$archive_dir"
digest=$(file_sha256 "$archive_dir/example-plugin.tgz")

good_manifest=$WORKDIR/good.json
cat >"$good_manifest" <<EOF
{
  "plugins": [
    {
      "name": "example-plugin",
      "archive": "$archive_dir/example-plugin.tgz",
      "sha256": "$digest"
    }
  ]
}
EOF

dest=$WORKDIR/out
mkdir -p "$dest"
MANIFEST_FILE=$good_manifest "$FETCH" "$dest" >/dev/null
test -f "$dest/example-plugin/main.js" || fail "expected extracted plugin"
pass "extracts a plugin whose digest matches"

upper_manifest=$WORKDIR/upper.json
upper_digest=$(printf '%s' "$digest" | tr 'a-f' 'A-F')
cat >"$upper_manifest" <<EOF
{
  "plugins": [
    {
      "name": "example-plugin",
      "archive": "$archive_dir/example-plugin.tgz",
      "sha256": "$upper_digest"
    }
  ]
}
EOF

MANIFEST_FILE=$upper_manifest "$FETCH" "$WORKDIR/upper-out" >/dev/null
test -f "$WORKDIR/upper-out/example-plugin/main.js" || fail "expected uppercase digest to match"
pass "accepts an uppercase digest"

bad_manifest=$WORKDIR/bad.json
cat >"$bad_manifest" <<EOF
{
  "plugins": [
    {
      "name": "example-plugin",
      "archive": "$archive_dir/example-plugin.tgz",
      "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    }
  ]
}
EOF

if MANIFEST_FILE=$bad_manifest "$FETCH" "$WORKDIR/bad-out" >/dev/null 2>"$WORKDIR/err"; then
  fail "expected checksum mismatch to fail"
fi
grep -q "Checksum mismatch" "$WORKDIR/err" || fail "expected checksum mismatch message"
pass "rejects a digest mismatch"

missing_manifest=$WORKDIR/missing.json
cat >"$missing_manifest" <<EOF
{
  "plugins": [
    {
      "name": "example-plugin",
      "archive": "$archive_dir/example-plugin.tgz"
    }
  ]
}
EOF

if MANIFEST_FILE=$missing_manifest "$FETCH" "$WORKDIR/missing-out" >/dev/null 2>"$WORKDIR/err-missing"; then
  fail "expected missing digest to fail"
fi
grep -q "missing a sha256 digest" "$WORKDIR/err-missing" || fail "expected missing digest message"
pass "rejects a plugin with no sha256"

echo "All tests passed."
