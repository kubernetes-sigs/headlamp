#!/bin/sh -e
set -e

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

DESTDIR=$1
MANIFEST_PATH=${BUILD_MANIFEST:-./build-manifest.json}

if [ -z "$DESTDIR" ]; then
  echo "Usage: $0 <destdir>" >&2
  exit 1
fi

if [ ! -f "$MANIFEST_PATH" ]; then
  echo "Error: build manifest not found at $MANIFEST_PATH" >&2
  exit 1
fi

TMPDIR=$(mktemp -d)
trap 'status=$?; rm -rf "$TMPDIR"; exit "$status"' EXIT

# Fetch plugins
echo "Fetching plugins (wdir: $TMPDIR)..."

# Validate every name before shell word splitting or any downloads. Slurp the
# input to reject empty files and multiple JSON documents as well as parse errors.
plugins=$(jq -ser '
  if length != 1 or (.[0] | type) != "object" or (.[0].plugins | type) != "array" then
    error("invalid build manifest: expected a plugins array")
  else
    .[0].plugins | map(.name) |
    if all(.[]; if type == "string" then
      length > 0 and . != "." and (contains("..") | not) and (test("[^A-Za-z0-9_.-]") | not)
    else false end) then
      join("\n")
    else
      error("invalid plugin name")
    end
  end
' "$MANIFEST_PATH")
# Keep jq outside normalization pipelines so its failures are never masked.
plugins=$(printf '%s\n' "$plugins" | tr -d '\r')
for plugin in $plugins; do
  echo "Fetching $plugin..."

  url=$(jq -r --arg name "$plugin" '.plugins[] | select(.name == $name) | .archive // empty' "$MANIFEST_PATH")
  url=$(printf '%s\n' "$url" | tr -d '\r')
  expected_sha256=$(jq -r --arg name "$plugin" '.plugins[] | select(.name == $name) | .sha256 // empty' "$MANIFEST_PATH")
  expected_sha256=$(printf '%s\n' "$expected_sha256" | tr 'A-F' 'a-f' | tr -d '\r')

  if [ -z "$url" ]; then
    echo "Error: missing archive URL for plugin $plugin" >&2
    exit 1
  fi

  if ! printf '%s\n' "$expected_sha256" | grep -Eq '^[0-9a-f]{64}$'; then
    echo "Error: missing or invalid sha256 digest for plugin $plugin" >&2
    exit 1
  fi

  archive_path="$TMPDIR/$plugin.tgz"
  curl -fsSL "$url" --output "$archive_path"

  printf '%s  %s\n' "$expected_sha256" "$archive_path" | sha256sum -c -

  archivedir="$TMPDIR/$plugin"
  mkdir -p "$archivedir"
  tar -xzf "$archive_path" -C "$archivedir" --wildcards '*/main.js' '*/package.json' '*/locales/*/translation.json'

  ls -lr "$archivedir"

  extracted_dir=$(find "$archivedir" -mindepth 1 -maxdepth 1 -type d)
  if [ -z "$extracted_dir" ]; then
    echo "Error: no extracted plugin directory found for $plugin" >&2
    exit 1
  fi

  dir="$DESTDIR/$plugin"
  mkdir -p "$dir"
  cp "$extracted_dir/main.js" "$extracted_dir/package.json" "$dir"
  if [ -d "$extracted_dir/locales" ]; then
    cp -r "$extracted_dir/locales" "$dir"
  fi

  echo " done"
done
