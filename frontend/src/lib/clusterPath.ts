/*
 * Copyright 2026 The Kubernetes Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

const ENCODED_CLUSTER_PATH_BYTES = new Set([
  '"'.charCodeAt(0),
  '#'.charCodeAt(0),
  '%'.charCodeAt(0),
  '<'.charCodeAt(0),
  '>'.charCodeAt(0),
  '?'.charCodeAt(0),
  '`'.charCodeAt(0),
  '{'.charCodeAt(0),
  '}'.charCodeAt(0),
]);

/**
 * Percent-encodes a cluster name for `/clusters/<cluster>/...` URL paths using
 * the same byte set as the backend's `escapeCookiePathSegment` so request paths
 * match `Set-Cookie` `Path` attributes in browsers.
 */
export function encodeClusterPathSegment(cluster: string): string {
  const bytes = new TextEncoder().encode(cluster);
  let encoded = '';
  for (const byte of bytes) {
    if (byte <= 0x20 || byte >= 0x7f || ENCODED_CLUSTER_PATH_BYTES.has(byte)) {
      encoded += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    } else {
      encoded += String.fromCharCode(byte);
    }
  }
  return encoded;
}

/** Decodes a single percent-encoded cluster segment without throwing on malformed escapes. */
export function decodeClusterPathParam(clusterParam: string): string {
  try {
    return decodeURIComponent(clusterParam);
  } catch {
    return clusterParam;
  }
}
