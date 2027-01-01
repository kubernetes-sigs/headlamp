/*
 * Copyright 2025 The Kubernetes Authors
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

import { Icon } from '@iconify/react';
import { useSnackbar } from 'notistack';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { KubeObject } from '../../../lib/k8s/KubeObject';
import { getClusterIdentityGeneration, IDENTITY_RESET_EVENT } from '../../../lib/queryClient';
import { Activity } from '../../activity/Activity';
import ActionButton, { ButtonStyle } from '../ActionButton';
import { fetchLatestKubeObject } from './fetchLatestKubeObject';
import ResourceComparison from './ResourceComparison';

/**
 * Whether the given items can be compared: exactly two objects of the same kind and apiVersion.
 * They may belong to different namespaces or clusters.
 */
export function canCompareResources(items: KubeObject[]): boolean {
  if (items.length !== 2) {
    return false;
  }
  const [first, second] = items;
  return (
    !!first.kind &&
    first.kind === second.kind &&
    first.jsonData?.apiVersion === second.jsonData?.apiVersion
  );
}

/** Describes an object by its cluster, namespace and name, e.g. "prod / default / web". */
export function getComparisonLabel(item: KubeObject): string {
  return [item.cluster, item.metadata.namespace, item.metadata.name].filter(Boolean).join(' / ');
}

function isPartialSecretRow(item: KubeObject): boolean {
  return item.kind === 'Secret' && !!item.jsonData && 'dataCount' in item.jsonData;
}

/**
 * Checks `get` permission for the item's cluster and namespace before refreshing via `apiGet`.
 * When `get` is denied or refreshing fails, falls back only to complete row data; compact Secret
 * list rows omit `data`, so they throw to avoid an incomplete comparison or forbidden request.
 */
async function fetchLatestOrCurrent(item: KubeObject): Promise<KubeObject> {
  try {
    if (typeof item.getAuthorization === 'function') {
      const auth = await item.getAuthorization('get', undefined, item.cluster);
      if (!auth?.status?.allowed) {
        if (isPartialSecretRow(item)) {
          throw new Error('Not authorized to get compact Secret resource');
        }
        return item;
      }
    }
    return await fetchLatestKubeObject(item);
  } catch (err) {
    console.error(
      'Error while fetching latest resource for comparison:',
      {
        kind: item.kind,
        name: item.metadata.name,
        namespace: item.metadata.namespace,
        cluster: item.cluster,
      },
      err
    );
    if (isPartialSecretRow(item)) {
      throw err;
    }
    return item;
  }
}

interface ComparisonActivityContentProps {
  activityId: string;
  original: KubeObject['jsonData'];
  modified: KubeObject['jsonData'];
  originalLabel: string;
  modifiedLabel: string;
  firstCluster: string;
  secondCluster: string;
  firstIdentityGeneration: string;
  secondIdentityGeneration: string;
}

/**
 * Renders a comparison snapshot inside an Activity and closes/clears it as soon
 * as either compared cluster changes identity (for example after logout or re-login).
 */
function ComparisonActivityContent({
  activityId,
  original,
  modified,
  originalLabel,
  modifiedLabel,
  firstCluster,
  secondCluster,
  firstIdentityGeneration,
  secondIdentityGeneration,
}: ComparisonActivityContentProps) {
  const isCurrent = useCallback(
    () =>
      firstIdentityGeneration === getClusterIdentityGeneration(firstCluster) &&
      secondIdentityGeneration === getClusterIdentityGeneration(secondCluster),
    [firstCluster, firstIdentityGeneration, secondCluster, secondIdentityGeneration]
  );
  const [identityIsCurrent, setIdentityIsCurrent] = useState(isCurrent);
  const current = identityIsCurrent && isCurrent();

  useEffect(() => {
    const closeForIdentityReset = (event: Event) => {
      const changedCluster = (event as CustomEvent<{ cluster?: string }>).detail?.cluster;
      if (
        (!changedCluster || changedCluster === firstCluster || changedCluster === secondCluster) &&
        !isCurrent()
      ) {
        setIdentityIsCurrent(false);
        Activity.close(activityId);
      }
    };
    if (!isCurrent()) {
      Activity.close(activityId);
    }
    window.addEventListener(IDENTITY_RESET_EVENT, closeForIdentityReset);
    return () => window.removeEventListener(IDENTITY_RESET_EVENT, closeForIdentityReset);
  }, [activityId, firstCluster, isCurrent, secondCluster]);

  if (!current) {
    return null;
  }

  return (
    <ResourceComparison
      original={original}
      modified={modified}
      originalLabel={originalLabel}
      modifiedLabel={modifiedLabel}
    />
  );
}

export interface CompareMultipleButtonProps {
  /** The two items to compare. */
  items: KubeObject[];
  buttonStyle?: ButtonStyle;
}

/**
 * Opens a read-only GitHub-style diff of two selected objects of the same kind in an Activity.
 */
export default function CompareMultipleButton({ items, buttonStyle }: CompareMultipleButtonProps) {
  const { t } = useTranslation(['translation']);
  const { enqueueSnackbar } = useSnackbar();
  const launchRequestRef = useRef(0);
  const mountedRef = useRef(true);
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const launchComparison = useCallback(async () => {
    if (!canCompareResources(items)) {
      return;
    }
    const requestId = ++launchRequestRef.current;
    const [initialFirst, initialSecond] = items;
    const firstIdentityGeneration = getClusterIdentityGeneration(initialFirst.cluster);
    const secondIdentityGeneration = getClusterIdentityGeneration(initialSecond.cluster);
    setIsLoading(true);
    try {
      const [first, second] = await Promise.all(items.map(fetchLatestOrCurrent));
      if (!mountedRef.current || requestId !== launchRequestRef.current) {
        return;
      }
      if (
        firstIdentityGeneration !== getClusterIdentityGeneration(first.cluster) ||
        secondIdentityGeneration !== getClusterIdentityGeneration(second.cluster)
      ) {
        return;
      }

      const activityId = `compare-${first.metadata.uid}-${second.metadata.uid}`;
      Activity.close(activityId);
      Activity.launch({
        id: activityId,
        // Comparing the same object across clusters or namespaces is the usual case, so only name
        // it once when both names match.
        title:
          first.metadata.name === second.metadata.name
            ? t('translation|Compare {{name}}', { name: first.metadata.name })
            : t('translation|Compare {{first}} and {{second}}', {
                first: first.metadata.name,
                second: second.metadata.name,
              }),
        cluster: first.cluster === second.cluster ? first.cluster : undefined,
        icon: <Icon icon="mdi:compare-horizontal" />,
        location: 'full',
        content: (
          <ComparisonActivityContent
            activityId={activityId}
            original={first.jsonData}
            modified={second.jsonData}
            originalLabel={getComparisonLabel(first)}
            modifiedLabel={getComparisonLabel(second)}
            firstCluster={first.cluster}
            secondCluster={second.cluster}
            firstIdentityGeneration={firstIdentityGeneration}
            secondIdentityGeneration={secondIdentityGeneration}
          />
        ),
      });
    } catch {
      if (!mountedRef.current || requestId !== launchRequestRef.current) {
        return;
      }
      enqueueSnackbar(t('translation|Failed to load resources'), {
        variant: 'error',
      });
    } finally {
      if (mountedRef.current && requestId === launchRequestRef.current) {
        setIsLoading(false);
      }
    }
  }, [enqueueSnackbar, items, t]);

  return (
    <ActionButton
      description={t('translation|Compare items')}
      buttonStyle={buttonStyle}
      onClick={launchComparison}
      icon="mdi:compare-horizontal"
      iconButtonProps={{ disabled: isLoading }}
    />
  );
}
