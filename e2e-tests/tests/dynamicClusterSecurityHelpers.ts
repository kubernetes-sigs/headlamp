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

/** Settings for a single-context kubeconfig built by encodeDynamicKubeconfig. */
interface DynamicKubeconfigOptions {
  /** Name used for the cluster, context, and user. */
  name: string;
  /** API server URL. */
  server: string;
  /** Inline bearer token. */
  token?: string;
  /** Exec credential plugin, which shared deployments must reject. */
  exec?: { command: string; apiVersion: string };
  /** Path of a token file, which shared deployments must reject. */
  tokenFile?: string;
  /** Whether to skip server certificate verification. Defaults to true. */
  insecureSkipTLSVerify?: boolean;
}

/**
 * Builds a base64 kubeconfig as the browser sends it for a stateless cluster.
 *
 * @param options - The cluster, server, and credential settings.
 * @returns The encoded kubeconfig.
 */
export function encodeDynamicKubeconfig(options: DynamicKubeconfigOptions): string {
  const user: Record<string, unknown> = {};
  if (options.token) {
    user.token = options.token;
  }
  if (options.exec) {
    user.exec = options.exec;
  }
  if (options.tokenFile) {
    user.tokenFile = options.tokenFile;
  }

  return Buffer.from(
    JSON.stringify({
      apiVersion: 'v1',
      kind: 'Config',
      clusters: [
        {
          name: options.name,
          cluster: {
            server: options.server,
            'insecure-skip-tls-verify': options.insecureSkipTLSVerify ?? true,
          },
        },
      ],
      contexts: [
        {
          name: options.name,
          context: { cluster: options.name, user: options.name },
        },
      ],
      users: [{ name: options.name, user }],
      'current-context': options.name,
    })
  ).toString('base64');
}

/**
 * Looks up the API server URL Headlamp reports for a configured cluster.
 *
 * @param request - A request client for the Headlamp server.
 * @param clusterName - The cluster to look up.
 * @returns The cluster's server URL.
 * @throws If /config does not list a server for the cluster.
 */
export async function serverForCluster(
  request: { get: (url: string) => Promise<{ json(): Promise<any> }> },
  clusterName: string
): Promise<string> {
  const config = await request.get('/config');
  const body = await config.json();
  const cluster = body.clusters.find(
    (candidate: { name: string }) => candidate.name === clusterName
  );
  if (!cluster?.server) {
    throw new Error(`Cluster ${clusterName} did not expose a server in /config`);
  }
  return cluster.server;
}
