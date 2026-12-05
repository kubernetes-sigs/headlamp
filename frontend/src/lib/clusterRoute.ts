/*
 * Copyright 2026 The Kubernetes Authors.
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

const CLUSTER_ROUTE_PREFIX = '~hl-v1-';

function encodeClusterPath(cluster: string): string {
  const bytes = new TextEncoder().encode(cluster);
  let binary = '';

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function decodeClusterPath(encodedCluster: string): string | undefined {
  try {
    const padded = encodedCluster
      .replaceAll('-', '+')
      .replaceAll('_', '/')
      .padEnd(Math.ceil(encodedCluster.length / 4) * 4, '=');
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    const cluster = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

    return cluster && encodeClusterPath(cluster) === encodedCluster ? cluster : undefined;
  } catch {
    return undefined;
  }
}

export function decodeClusterRouteParam(
  clusterParam: string,
  alreadyDecoded = false
): string[] | undefined {
  const decoded: string[] = [];
  for (const segment of clusterParam.split('+')) {
    try {
      const routeName = alreadyDecoded ? segment : decodeURIComponent(segment);
      if (routeName.startsWith(CLUSTER_ROUTE_PREFIX)) {
        const opaque = decodeClusterPath(routeName.slice(CLUSTER_ROUTE_PREFIX.length));
        if (!opaque) {
          return undefined;
        }

        decoded.push(opaque);
      } else {
        decoded.push(routeName);
      }
    } catch {
      return undefined;
    }
  }

  return decoded;
}

export function encodeClusterRoute(cluster: string): string {
  if (cluster === '.' || cluster === '..' || cluster.startsWith('~hl-')) {
    return `${CLUSTER_ROUTE_PREFIX}${encodeClusterPath(cluster)}`;
  }

  return encodeURIComponent(cluster).replaceAll('%3A', ':');
}
