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

import * as jsyaml from 'js-yaml';
import _ from 'lodash';
import { decodeBase64 } from '../helpers/base64';
import { fingerprintStatelessConfig } from '../stateless/configFingerprint';
import { kubeconfigContextNames } from '../stateless/findMatchingContexts';
import type { KubeconfigObject } from './k8s/kubeconfig';

export interface PreparedClusterConnection {
  kubeconfig: string | null;
  stored: boolean;
}

/** Rejects transport setup before a replacement backend connection is prepared. */
export class ClusterPreparationPendingError extends Error {
  constructor(cluster: string) {
    super(`Cluster ${cluster} is still being prepared.`);
    this.name = 'ClusterPreparationPendingError';
  }
}

const preparedConnections = new Map<string, PreparedClusterConnection>();
const preparingClusters = new Set<string>();
const kubeconfigMutationCounts = new Map<string, number>();
const pendingImportCounts = new Map<string, number>();
const ordinaryImportGenerations = new Map<string, number>();
const pendingOrdinaryKubeconfigRows = new Map<number, string>();
const ordinaryImportSnapshots = new Map<
  string,
  { document: string; previous: PreparedClusterConnection | undefined; generation: number }
>();
const validatedOrdinaryDocuments = new Map<string, string>();
const retainedConnections = new Map<string, number>();
const connectionRevisions = new Map<string, number>();
const acceptedStoredConfigs = new Map<number, string[]>();
let latestAcceptedRevision: number | undefined;
const completedPreparationIdentities = new Map<
  string,
  { document: string; previous: string; identity: string }
>();
const activePreparationIdentities = new Map<
  string,
  Map<number, Map<string, { previous: string; identity: string }>>
>();
const connectionCapabilities = new Map<string, Map<string, string>>();
interface ActivePreparationRun {
  id: number;
  signal: AbortSignal;
}

let nextPreparationRunId = 0;
const activePreparationRuns = new Map<string, ActivePreparationRun>();
const retiredPreparationRuns = new Map<string, Set<number>>();
const preparationOwnedKubeconfigs = new Map<string, Map<number, Set<string>>>();

function advanceClusterConnectionRevision(cluster: string) {
  connectionRevisions.set(cluster, (connectionRevisions.get(cluster) ?? 0) + 1);
}

function pruneClusterConnectionCapabilities(cluster: string, ...kubeconfigs: (string | null)[]) {
  const capabilities = connectionCapabilities.get(cluster);
  if (!capabilities) return;
  const retained = new Set(kubeconfigs.filter((kubeconfig): kubeconfig is string => !!kubeconfig));
  for (const kubeconfig of capabilities.keys()) {
    if (!retained.has(kubeconfig)) capabilities.delete(kubeconfig);
  }
  if (capabilities.size === 0) connectionCapabilities.delete(cluster);
}

function boundClusterConnectionCapabilities(cluster: string, retainedKubeconfig: string | null) {
  const capabilities = connectionCapabilities.get(cluster);
  if (!capabilities) return;
  while (capabilities.size > 4) {
    const obsolete = [...capabilities.keys()].find(kubeconfig => kubeconfig !== retainedKubeconfig);
    if (obsolete === undefined) return;
    capabilities.delete(obsolete);
  }
}

function kubeconfigContextAliases(
  kubeconfig: string,
  cluster: string,
  includeRawAliases = false
): Set<string> {
  const aliases = new Set<string>();
  try {
    const parsed = jsyaml.load(decodeBase64(kubeconfig)) as KubeconfigObject;
    for (const context of parsed?.contexts ?? []) {
      const names = kubeconfigContextNames(context);
      if (
        names.aliases.includes(cluster) ||
        (includeRawAliases && names.mutationAliases.includes(cluster))
      ) {
        aliases.add(names.effective);
      }
    }
  } catch {
    // The backend remains the authority for kubeconfig validation.
  }
  return aliases;
}

/** Records raw stored documents privately for one accepted Redux snapshot revision. */
export function rememberAcceptedStoredKubeconfigs(revision: number, kubeconfigs: string[]) {
  latestAcceptedRevision = revision;
  acceptedStoredConfigs.delete(revision);
  acceptedStoredConfigs.set(revision, [...kubeconfigs]);
  while (acceptedStoredConfigs.size > 4) {
    const oldest = acceptedStoredConfigs.keys().next().value;
    if (oldest === undefined) break;
    acceptedStoredConfigs.delete(oldest);
  }
}

/** Publishes a parsed import by extending the previous accepted document snapshot. */
export function rememberImportedStoredKubeconfig(
  previousRevision: number,
  revision: number,
  kubeconfig: string
) {
  const previous = acceptedStoredConfigs.get(previousRevision) ?? [];
  const snapshot = [...previous, kubeconfig];
  rememberAcceptedStoredKubeconfigs(revision, snapshot);
  return snapshot;
}

/** Resolves one cluster from the raw documents paired with its accepted config revision. */
export function getAcceptedStoredKubeconfig(cluster: string, revision: number): string | undefined {
  return findStoredKubeconfigInSnapshot(cluster, acceptedStoredConfigs.get(revision) ?? []);
}

export function getAcceptedStoredKubeconfigs(revision: number): string[] {
  return [...(acceptedStoredConfigs.get(revision) ?? [])];
}

export function getClusterPreparationIdentity(cluster: string, document: string): string {
  const active = activePreparationRuns.get(cluster);
  const activeIdentity =
    active && activePreparationIdentities.get(cluster)?.get(active.id)?.get(document);
  if (activeIdentity) return activeIdentity.identity;
  const completed = completedPreparationIdentities.get(cluster);
  if (completed?.document === document) return completed.identity;
  if (
    completed?.previous === document &&
    preparedConnections.get(cluster)?.kubeconfig === completed.document
  ) {
    return fingerprintStatelessConfig([document, 'rollback', completed.document]);
  }
  return fingerprintStatelessConfig([document]);
}

/** Preserves sibling contexts when an SDK import appends a new stored row. */
export function appendAcceptedStoredKubeconfig(
  revision: number,
  cluster: string,
  kubeconfig: string
) {
  if (!acceptedStoredConfigs.has(revision)) return;
  const snapshot = getAcceptedStoredKubeconfigs(revision);
  if (getAcceptedStoredKubeconfig(cluster, revision) === kubeconfig) return;
  snapshot.push(kubeconfig);
  rememberAcceptedStoredKubeconfigs(revision, snapshot);
}

/** Keeps an accepted target snapshot current after an in-place tag write. */
export function replaceAcceptedStoredKubeconfig(
  revision: number,
  cluster: string,
  kubeconfig: string
) {
  if (!acceptedStoredConfigs.has(revision)) return;
  const snapshot = getAcceptedStoredKubeconfigs(revision);
  const index = snapshot.findLastIndex(
    document => kubeconfigContextAliases(document, cluster).size > 0
  );
  if (index >= 0) snapshot[index] = kubeconfig;
  else snapshot.push(kubeconfig);
  rememberAcceptedStoredKubeconfigs(revision, snapshot);
}

/** Finds the latest document representing one cluster in a snapshot. */
export function findStoredKubeconfigInSnapshot(
  cluster: string,
  kubeconfigs: string[]
): string | undefined {
  return kubeconfigs.findLast(kubeconfig => kubeconfigContextAliases(kubeconfig, cluster).size > 0);
}

/** Hides an ordinary SDK row from inventory until its parse succeeds. */
export function markOrdinaryKubeconfigPending(id: number, kubeconfig: string) {
  pendingOrdinaryKubeconfigRows.set(id, kubeconfig);
}

export function settleOrdinaryKubeconfigRow(id: number, kubeconfig: string) {
  if (pendingOrdinaryKubeconfigRows.get(id) === kubeconfig)
    pendingOrdinaryKubeconfigRows.delete(id);
}

export function isOrdinaryKubeconfigRowPending(id: IDBValidKey, kubeconfig: string): boolean {
  return typeof id === 'number' && pendingOrdinaryKubeconfigRows.get(id) === kubeconfig;
}

/** Restores a prior prepared state only if this exact import still owns it. */
export function captureClusterConnectionKubeconfig(kubeconfig: string) {
  const snapshots = new Map<string, PreparedClusterConnection | undefined>();
  const generations = new Map<string, number>();
  try {
    const parsed = jsyaml.load(decodeBase64(kubeconfig)) as KubeconfigObject;
    for (const context of parsed?.contexts ?? []) {
      for (const name of kubeconfigContextNames(context).aliases) {
        const current = preparedConnections.get(name);
        const pending = ordinaryImportSnapshots.get(name);
        if (current?.kubeconfig !== validatedOrdinaryDocuments.get(name))
          validatedOrdinaryDocuments.delete(name);
        snapshots.set(
          name,
          pending && pending.document === current?.kubeconfig ? pending.previous : current
        );
      }
    }
  } catch {
    /* The backend validates malformed imports. */
  }
  const mark = () => {
    for (const [cluster, previous] of snapshots) {
      const generation = ordinaryImportGenerations.get(cluster) ?? 0;
      generations.set(cluster, generation);
      ordinaryImportSnapshots.set(cluster, { document: kubeconfig, previous, generation });
    }
  };
  const isCurrent = (cluster?: string) => {
    if (cluster)
      return (
        !generations.has(cluster) ||
        generations.get(cluster) === (ordinaryImportGenerations.get(cluster) ?? 0)
      );
    return [...generations].every(
      ([name, generation]) => generation === (ordinaryImportGenerations.get(name) ?? 0)
    );
  };
  const rollback = () => {
    for (const [cluster, previous] of snapshots) {
      if (generations.get(cluster) !== (ordinaryImportGenerations.get(cluster) ?? 0)) continue;
      if (ordinaryImportSnapshots.get(cluster)?.document === kubeconfig)
        ordinaryImportSnapshots.delete(cluster);
      if (validatedOrdinaryDocuments.get(cluster) === kubeconfig) continue;
      const current = preparedConnections.get(cluster);
      if (current?.kubeconfig === kubeconfig) {
        if (previous) preparedConnections.set(cluster, previous);
        else preparedConnections.delete(cluster);
        advanceClusterConnectionRevision(cluster);
      }
      pendingImportCounts.delete(cluster);
    }
  };
  return { mark, rollback, isCurrent };
}

/** Marks an ordinary import as validated so a later rejected duplicate cannot undo it. */
export function settleClusterConnectionKubeconfig(kubeconfig: string, target?: string) {
  try {
    const parsed = jsyaml.load(decodeBase64(kubeconfig)) as KubeconfigObject;
    for (const context of parsed?.contexts ?? []) {
      for (const cluster of kubeconfigContextNames(context).aliases) {
        if (target && cluster !== target) continue;
        if (ordinaryImportSnapshots.get(cluster)?.document === kubeconfig)
          ordinaryImportSnapshots.delete(cluster);
        validatedOrdinaryDocuments.set(cluster, kubeconfig);
      }
    }
  } catch {
    /* The backend validates malformed imports. */
  }
}

/** Reports whether a completed connection is stale for the accepted raw document. */
export function completedConnectionNeedsReplacement(cluster: string, kubeconfig: string): boolean {
  const completed = preparedConnections.get(cluster);
  return !!completed && completed.kubeconfig !== kubeconfig;
}

/** Returns whether a kubeconfig replacement changes only user credentials. */
export function isCredentialOnlyKubeconfigReplacement(previous: string, next: string): boolean {
  try {
    const withoutCredentials = (value: string) => {
      const parsed = jsyaml.load(decodeBase64(value)) as KubeconfigObject;
      return {
        ...parsed,
        users: parsed.users?.map(user => ({ name: user.name, user: {} })),
      };
    };
    return _.isEqual(withoutCredentials(previous), withoutCredentials(next));
  } catch {
    return false;
  }
}

/** Keeps the last prepared request identity while replacement preparation is active. */
export function beginClusterConnectionPreparation(cluster: string) {
  if (!preparingClusters.has(cluster)) {
    advanceClusterConnectionRevision(cluster);
    preparingClusters.add(cluster);
    return true;
  }
  return false;
}

/**
 * Pins every connection represented by a kubeconfig before storage publishes it.
 * Invalid documents are left to the parser so storing them cannot fail earlier.
 */
export function beginClusterConnectionKubeconfigMutation(kubeconfig: string, cluster?: string) {
  return beginOwnedClusterConnectionKubeconfigMutation(kubeconfig, cluster, false);
}

export function beginPreparationOwnedKubeconfigMutation(
  kubeconfig: string,
  cluster?: string,
  preparationRunId?: number
) {
  return beginOwnedClusterConnectionKubeconfigMutation(kubeconfig, cluster, true, preparationRunId);
}

/** Validates an explicitly supplied SDK run before it can change storage. */
export function assertPreparationRunForKubeconfig(kubeconfig: string, runId: number) {
  const parsed = jsyaml.load(decodeBase64(kubeconfig)) as KubeconfigObject;
  const matches = parsed?.contexts?.some(context =>
    kubeconfigContextNames(context).aliases.some(name => {
      const active = activePreparationRuns.get(name);
      return active?.id === runId && !active.signal.aborted;
    })
  );
  if (!matches) throw new DOMException('Cluster preparation is no longer active.', 'AbortError');
}

/** Reports overlap without assigning an ordinary import to a hook. */
export function hasActivePreparationForKubeconfig(kubeconfig: string): boolean {
  try {
    const parsed = jsyaml.load(decodeBase64(kubeconfig)) as KubeconfigObject;
    return (
      parsed?.contexts?.some(context =>
        kubeconfigContextNames(context).aliases.some(name => {
          const active = activePreparationRuns.get(name);
          return !!active && !active.signal.aborted;
        })
      ) === true
    );
  } catch {
    return false;
  }
}

/** Finds a uniquely active preparation represented by an internal refresh. */
export function getActivePreparationRunForKubeconfig(kubeconfig: string): number | undefined {
  const matches = new Set<number>();
  try {
    const parsed = jsyaml.load(decodeBase64(kubeconfig)) as KubeconfigObject;
    for (const context of parsed?.contexts ?? []) {
      for (const name of kubeconfigContextNames(context).aliases) {
        const run = activePreparationRuns.get(name);
        if (run && !run.signal.aborted) matches.add(run.id);
      }
    }
  } catch {
    return undefined;
  }
  return matches.size === 1 ? [...matches][0] : undefined;
}

function beginOwnedClusterConnectionKubeconfigMutation(
  kubeconfig: string,
  cluster: string | undefined,
  preparationOwned: boolean,
  preparationRunId?: number
) {
  const protectedClusters = new Set<string>();
  const preparationOwners = new Map<string, ActivePreparationRun>();
  const explicitOwner = preparationRunId !== undefined && preparationOwned;
  try {
    const parsed = jsyaml.load(decodeBase64(kubeconfig)) as KubeconfigObject;
    const clusters = cluster
      ? kubeconfigContextAliases(kubeconfig, cluster, true)
      : new Set<string>();
    if (!cluster) {
      for (const context of parsed?.contexts ?? []) {
        for (const name of kubeconfigContextNames(context).aliases) clusters.add(name);
      }
    }
    for (const cluster of clusters) {
      protectedClusters.add(cluster);
      if (preparationOwned) {
        const active = activePreparationRuns.get(cluster);
        const owner =
          preparationRunId !== undefined
            ? active?.id === preparationRunId && !active.signal.aborted
              ? active
              : undefined
            : (retiredPreparationRuns.get(cluster)?.size ?? 0) === 0 &&
              active &&
              !active.signal.aborted
            ? active
            : undefined;
        if (owner) preparationOwners.set(cluster, owner);
      }
    }
  } catch (error) {
    if (explicitOwner) throw error;
    // The backend remains the authority for kubeconfig validation.
  }
  const owner = preparationOwners.values().next().value as ActivePreparationRun | undefined;
  const assertActive = () => {
    if (!explicitOwner) return;
    if (
      !owner ||
      owner.signal.aborted ||
      ![...preparationOwners].some(
        ([target, active]) => activePreparationRuns.get(target)?.id === active.id
      )
    ) {
      throw new DOMException('Cluster preparation is no longer active.', 'AbortError');
    }
  };
  assertActive();
  for (const cluster of protectedClusters) {
    kubeconfigMutationCounts.set(cluster, (kubeconfigMutationCounts.get(cluster) ?? 0) + 1);
  }
  const release = (commit: boolean) => {
    if (commit) assertActive();
    for (const cluster of protectedClusters) {
      const remaining = (kubeconfigMutationCounts.get(cluster) ?? 1) - 1;
      if (remaining > 0) {
        kubeconfigMutationCounts.set(cluster, remaining);
      } else {
        kubeconfigMutationCounts.delete(cluster);
      }
      if (commit) {
        if (!preparationOwned)
          ordinaryImportGenerations.set(cluster, (ordinaryImportGenerations.get(cluster) ?? 0) + 1);
        pendingImportCounts.set(cluster, (pendingImportCounts.get(cluster) ?? 0) + 1);
        const owner = preparationOwners.get(cluster);
        if (owner && !owner.signal.aborted && activePreparationRuns.get(cluster)?.id === owner.id) {
          const ownedByRun = preparationOwnedKubeconfigs.get(cluster) ?? new Map();
          const owned = ownedByRun.get(owner.id) ?? new Set<string>();
          owned.add(kubeconfig);
          ownedByRun.set(owner.id, owned);
          preparationOwnedKubeconfigs.set(cluster, ownedByRun);
          const previous =
            latestAcceptedRevision === undefined
              ? undefined
              : getAcceptedStoredKubeconfig(cluster, latestAcceptedRevision);
          if (previous && previous !== kubeconfig) {
            const identities =
              activePreparationIdentities.get(cluster) ??
              new Map<number, Map<string, { previous: string; identity: string }>>();
            const documents =
              identities.get(owner.id) ?? new Map<string, { previous: string; identity: string }>();
            if (!documents.has(kubeconfig))
              documents.set(kubeconfig, {
                previous,
                identity: getClusterPreparationIdentity(cluster, previous),
              });
            identities.set(owner.id, documents);
            activePreparationIdentities.set(cluster, identities);
          }
        }
      }
    }
    return protectedClusters;
  };
  return {
    commit: () => release(true),
    rollback: () => release(false),
    assertActive,
    signal: explicitOwner ? owner?.signal : undefined,
  };
}

export function beginClusterPreparationRun(cluster: string, signal: AbortSignal) {
  const run = { id: ++nextPreparationRunId, signal };
  activePreparationRuns.set(cluster, run);
  let released = false;
  return {
    id: run.id,
    release: () => {
      if (released) return;
      released = true;
      if (activePreparationRuns.get(cluster)?.id !== run.id) return;
      activePreparationRuns.delete(cluster);
      activePreparationIdentities.get(cluster)?.delete(run.id);
      if (activePreparationIdentities.get(cluster)?.size === 0)
        activePreparationIdentities.delete(cluster);
      preparationOwnedKubeconfigs.get(cluster)?.delete(run.id);
      if (preparationOwnedKubeconfigs.get(cluster)?.size === 0) {
        preparationOwnedKubeconfigs.delete(cluster);
      }
    },
  };
}

export function retireClusterPreparationRun(cluster: string, runId: number) {
  const retired = retiredPreparationRuns.get(cluster) ?? new Set<number>();
  retired.add(runId);
  retiredPreparationRuns.set(cluster, retired);
}

export function settleClusterPreparationRun(cluster: string, runId: number) {
  const retired = retiredPreparationRuns.get(cluster);
  retired?.delete(runId);
  if (retired?.size === 0) retiredPreparationRuns.delete(cluster);
}

export function isPreparationOwnedKubeconfig(
  cluster: string,
  kubeconfig: string,
  runId: number
): boolean {
  return preparationOwnedKubeconfigs.get(cluster)?.get(runId)?.has(kubeconfig) === true;
}

export function isActivePreparationOwnedKubeconfig(cluster: string, kubeconfig: string): boolean {
  for (const run of activePreparationRuns.values()) {
    if (isPreparationOwnedKubeconfig(cluster, kubeconfig, run.id)) return true;
  }
  return false;
}

export function isCompletedPreparationOwnedKubeconfig(
  cluster: string,
  kubeconfig: string
): boolean {
  return completedPreparationIdentities.get(cluster)?.document === kubeconfig;
}

/** Pins every alias of one refreshed context without pinning unrelated contexts. */
export function beginClusterConnectionContextMutation(kubeconfig: string, cluster: string) {
  const newlyPinned: string[] = [];
  for (const alias of kubeconfigContextAliases(kubeconfig, cluster, true)) {
    if (beginClusterConnectionPreparation(alias)) {
      newlyPinned.push(alias);
    }
  }
  return newlyPinned;
}

/** Publishes a connection only after all preparation work has succeeded. */
export function completeClusterConnectionPreparation(
  cluster: string,
  connection: PreparedClusterConnection
) {
  const active = activePreparationRuns.get(cluster);
  if (
    active &&
    connection.kubeconfig &&
    isPreparationOwnedKubeconfig(cluster, connection.kubeconfig, active.id)
  ) {
    const activeIdentity = activePreparationIdentities
      .get(cluster)
      ?.get(active.id)
      ?.get(connection.kubeconfig);
    const previous =
      activeIdentity?.previous ??
      (latestAcceptedRevision === undefined
        ? undefined
        : getAcceptedStoredKubeconfig(cluster, latestAcceptedRevision));
    if (previous && previous !== connection.kubeconfig) {
      const identity = activeIdentity?.identity ?? getClusterPreparationIdentity(cluster, previous);
      completedPreparationIdentities.set(cluster, {
        document: connection.kubeconfig,
        previous,
        identity,
      });
      if (latestAcceptedRevision !== undefined)
        appendAcceptedStoredKubeconfig(latestAcceptedRevision, cluster, connection.kubeconfig);
    }
  } else if (completedPreparationIdentities.has(cluster)) {
    completedPreparationIdentities.delete(cluster);
  }
  preparedConnections.set(cluster, connection);
  pruneClusterConnectionCapabilities(cluster, connection.kubeconfig);
  advanceClusterConnectionRevision(cluster);
  preparingClusters.delete(cluster);
  pendingImportCounts.delete(cluster);
}

/** Publishes a replacement to every raw or custom alias of the refreshed context. */
export function completeClusterConnectionContextMutation(
  previousKubeconfig: string,
  nextKubeconfig: string,
  cluster: string
) {
  const aliases = kubeconfigContextAliases(previousKubeconfig, cluster, true);
  for (const alias of kubeconfigContextAliases(nextKubeconfig, cluster, true)) aliases.add(alias);
  if (aliases.size === 0) aliases.add(cluster);
  for (const alias of aliases) {
    completeClusterConnectionPreparation(alias, {
      stored: true,
      kubeconfig: nextKubeconfig,
    });
  }
}

/** Keeps the previous prepared connection after replacement preparation fails. */
export function failClusterConnectionPreparation(cluster: string) {
  preparingClusters.add(cluster);
}

/** Releases an import marker only when there is no retained prepared connection. */
export function releaseImportedClusterConnection(cluster: string) {
  if (!retainedConnections.has(cluster)) {
    preparingClusters.delete(cluster);
    pendingImportCounts.delete(cluster);
    preparedConnections.delete(cluster);
  }
}

/** Releases stale import protection after a full stored-config snapshot is accepted. */
export function reconcileCompletedKubeconfigImports() {
  for (const cluster of pendingImportCounts.keys()) {
    if (!kubeconfigMutationCounts.has(cluster) && !retainedConnections.has(cluster)) {
      pendingImportCounts.delete(cluster);
    }
  }
}

/** Stops pinning when the retained prepared view no longer owns the replacement. */
export function releaseClusterConnectionPreparation(cluster: string) {
  preparingClusters.delete(cluster);
}

/**
 * Resolves the request connection without consulting mutable configuration while a
 * replacement is pending or after it has failed.
 */
export function getPreparedClusterConnection(
  cluster: string
): PreparedClusterConnection | undefined {
  if (
    !preparingClusters.has(cluster) &&
    !kubeconfigMutationCounts.has(cluster) &&
    !pendingImportCounts.has(cluster)
  ) {
    return undefined;
  }
  return preparedConnections.get(cluster) ?? { stored: false, kubeconfig: null };
}

/** Returns the last completed snapshot, independently of current pinning state. */
export function getCompletedClusterConnection(
  cluster: string
): PreparedClusterConnection | undefined {
  return preparedConnections.get(cluster);
}

/**
 * Resolves request provenance from the last successful preparation while a
 * replacement is pending or a retained view still owns that connection. This
 * also protects against storage mutations performed by another browser tab.
 */
export async function resolveClusterRequestKubeconfig(cluster: string): Promise<string | null> {
  const prepared = getPreparedClusterConnection(cluster);
  if (prepared) {
    if (!prepared.stored) {
      throw new ClusterPreparationPendingError(cluster);
    }
    return prepared.kubeconfig;
  }
  if (retainedConnections.has(cluster)) {
    const retained = preparedConnections.get(cluster);
    if (retained) return retained.stored ? retained.kubeconfig : null;
  }
  const revision = connectionRevisions.get(cluster) ?? 0;
  const kubeconfig = await findKubeconfigByClusterName(cluster);
  const newlyGuarded = getPreparedClusterConnection(cluster);
  if (newlyGuarded) {
    if (!newlyGuarded.stored) {
      throw new ClusterPreparationPendingError(cluster);
    }
    return newlyGuarded.kubeconfig;
  }
  if (retainedConnections.has(cluster)) {
    const retained = preparedConnections.get(cluster);
    if (retained) return retained.stored ? retained.kubeconfig : null;
  }
  if ((connectionRevisions.get(cluster) ?? 0) !== revision) {
    return resolveClusterRequestKubeconfig(cluster);
  }
  return kubeconfig;
}

export function rememberClusterConnectionCapability(
  cluster: string,
  kubeconfig: string,
  capability: string | null
) {
  if (!capability) return;
  const preparedKubeconfig = preparedConnections.get(cluster)?.kubeconfig ?? null;
  const capabilities = connectionCapabilities.get(cluster) ?? new Map<string, string>();
  capabilities.set(kubeconfig, capability);
  connectionCapabilities.set(cluster, capabilities);
  boundClusterConnectionCapabilities(cluster, preparedKubeconfig);
}

export function getClusterConnectionCapability(
  cluster: string,
  kubeconfig: string
): string | undefined {
  return connectionCapabilities.get(cluster)?.get(kubeconfig);
}

export function invalidateClusterConnectionCapabilities(cluster?: string) {
  if (cluster) connectionCapabilities.delete(cluster);
  else connectionCapabilities.clear();
}

/** Records a connection only after its normal cluster preparation has succeeded. */
export async function rememberPreparedClusterConnection(cluster: string): Promise<void> {
  const revision = connectionRevisions.get(cluster) ?? 0;
  const kubeconfig = await findKubeconfigByClusterName(cluster);
  if ((connectionRevisions.get(cluster) ?? 0) !== revision) return;
  preparedConnections.set(cluster, { stored: kubeconfig !== null, kubeconfig });
}

/** Retains snapshots only while a prepared cluster view is actually mounted. */
export function retainPreparedClusterConnection(cluster: string) {
  retainedConnections.set(cluster, (retainedConnections.get(cluster) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (retainedConnections.get(cluster) ?? 1) - 1;
    if (remaining > 0) {
      retainedConnections.set(cluster, remaining);
    } else {
      retainedConnections.delete(cluster);
    }
  };
}

/** Test helper for isolating process-global request snapshots. */
export function resetPreparedClusterConnections() {
  preparedConnections.clear();
  preparingClusters.clear();
  retainedConnections.clear();
  connectionRevisions.clear();
  acceptedStoredConfigs.clear();
  latestAcceptedRevision = undefined;
  completedPreparationIdentities.clear();
  activePreparationIdentities.clear();
  kubeconfigMutationCounts.clear();
  pendingImportCounts.clear();
  ordinaryImportGenerations.clear();
  pendingOrdinaryKubeconfigRows.clear();
  ordinaryImportSnapshots.clear();
  validatedOrdinaryDocuments.clear();
  connectionCapabilities.clear();
  activePreparationRuns.clear();
  retiredPreparationRuns.clear();
  preparationOwnedKubeconfigs.clear();
}
import { findKubeconfigByClusterName } from '../stateless/findKubeconfigByClusterName';
