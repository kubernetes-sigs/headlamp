#!/bin/sh -e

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

if [ -z "$DESTDIR" ]; then
  echo "Usage: $0 <destdir>"
  exit 1
fi

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
MANIFEST=${MANIFEST_FILE:-$SCRIPT_DIR/build-manifest.json}

if [ ! -f "$MANIFEST" ]; then
  echo "Manifest not found: $MANIFEST" >&2
  exit 1
fi

file_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    openssl dgst -sha256 "$1" | awk '{print $NF}'
  fi
}

verify_sha256() {
  archive=$1
  expected=$2
  name=$3

  case "$expected" in
    '' | null)
      echo "Plugin $name is missing a sha256 digest in the manifest" >&2
      exit 1
      ;;
  esac

  if ! echo "$expected" | grep -Eq '^[a-fA-F0-9]{64}$'; then
    echo "Plugin $name has an invalid sha256 digest: $expected" >&2
    exit 1
  fi

  # Checksum tools print lowercase hex, so compare case-insensitively.
  expected=$(printf '%s' "$expected" | tr 'A-F' 'a-f')
  actual=$(file_sha256 "$archive" | tr 'A-F' 'a-f')
  if [ "$actual" != "$expected" ]; then
    echo "Checksum mismatch for $name: expected $expected, got $actual" >&2
    exit 1
  fi
}

TMPDIR=$(mktemp -d)
trap 'rm -rf "$TMPDIR"' EXIT

echo "Fetching plugins (wdir: $TMPDIR)..."

manifest=$(cat "$MANIFEST")

plugins=$(echo "$manifest" | jq -r '.plugins[] | .name')
for plugin in $plugins; do
  echo "Fetching $plugin..."

  url=$(echo "$manifest" | jq -r ".plugins[] | select(.name == \"$plugin\") | .archive")
  sha256=$(echo "$manifest" | jq -r ".plugins[] | select(.name == \"$plugin\") | .sha256")
  archive_path=$TMPDIR/$plugin.tgz

  case "$url" in
    https://*)
      curl -sL "$url" --output "$archive_path"
      ;;
    /* | ./* | ../*)
      cp "$url" "$archive_path"
      ;;
    *)
      echo "Plugin $plugin archive must be an https URL or a local path" >&2
      exit 1
      ;;
  esac

  verify_sha256 "$archive_path" "$sha256" "$plugin"

  archivedir=$TMPDIR/$plugin
  mkdir -p "$archivedir"
  # Copy only the plugin files Headlamp loads. Avoid GNU tar --wildcards so
  # the script can be tested on macOS (BSD tar) as well as in the container.
  tar -xzf "$archive_path" -C "$archivedir"

  ls -lr "$archivedir"

  extracted_dir=$(find "$archivedir" -mindepth 1 -maxdepth 1 -type d)

  dir=$DESTDIR/$plugin
  mkdir -p "$dir"
  cp "$extracted_dir/main.js" "$extracted_dir/package.json" "$dir"
  if [ -d "$extracted_dir/locales" ]; then
    cp -r "$extracted_dir/locales" "$dir"
  fi

  echo " done"
done
