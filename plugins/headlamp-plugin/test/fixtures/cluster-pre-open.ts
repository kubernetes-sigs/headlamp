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

import {
  type ClusterPreOpenContext,
  type ClusterPreOpenHook,
  Headlamp,
  registerClusterProviderPreOpen,
} from '@kinvolk/headlamp-plugin/lib';

const hook: ClusterPreOpenHook = async context => {
  const cluster: string = context.cluster;
  const clusterConf: unknown = context.clusterConf;
  const signal: AbortSignal | undefined = context.signal;
  const reportProgress: ((message: string) => void) | undefined = context.reportProgress;
  const exactContext: ClusterPreOpenContext = context;
  const inferredContext: Parameters<ClusterPreOpenHook>[0] = exactContext;

  if (signal?.aborted) return;
  if (clusterConf) reportProgress?.(`Preparing ${cluster}`);
  await Promise.resolve(inferredContext.cluster);
};

registerClusterProviderPreOpen(hook);
registerClusterProviderPreOpen(async context => {
  const exactContext: ClusterPreOpenContext = context;
  const cluster: string = exactContext.cluster;
  const clusterConf: unknown = exactContext.clusterConf;
  const signal: AbortSignal | undefined = exactContext.signal;
  const reportProgress: ((message: string) => void) | undefined = exactContext.reportProgress;
  const preparationRunId: number | undefined = exactContext.preparationRunId;

  if (!signal?.aborted && clusterConf) reportProgress?.(cluster);
  if (preparationRunId !== undefined) signal?.throwIfAborted();
  await Headlamp.setCluster({
    kubeconfig: 'published',
    preparationRunId: context.preparationRunId,
  });
  // @ts-expect-error The public context is not an untyped object.
  exactContext.cluster = cluster;
});
