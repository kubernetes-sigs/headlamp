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

import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import StorageClass from '../../lib/k8s/storageClass';
import ResourceListView from '../common/Resource/ResourceListView';

function getCreationTimeMs(storageClass: StorageClass): number {
  const timestamp = storageClass.metadata?.creationTimestamp;
  if (!timestamp) {
    return -Infinity;
  }
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? -Infinity : parsed;
}

// Matches Kubernetes/kubectl: newest creationTimestamp wins, then alphabetically first name.
function getEffectiveDefaultStorageClasses(items: StorageClass[]): Map<string, string> {
  const winners = new Map<string, { name: string; createdAt: number }>();

  for (const item of items) {
    if (!item?.isDefault) {
      continue;
    }
    const name = item.metadata?.name;
    if (!name) {
      continue;
    }
    const cluster = item.cluster ?? '';
    const createdAt = getCreationTimeMs(item);
    const current = winners.get(cluster);

    if (
      !current ||
      createdAt > current.createdAt ||
      (createdAt === current.createdAt && name < current.name)
    ) {
      winners.set(cluster, { name, createdAt });
    }
  }

  return new Map(Array.from(winners, ([cluster, winner]) => [cluster, winner.name]));
}

export default function ClassList() {
  const { t } = useTranslation('glossary');
  const { items } = StorageClass.useList();
  const effectiveDefaults = useMemo(
    () => (items ? getEffectiveDefaultStorageClasses(items) : null),
    [items]
  );

  function isEffectiveDefault(resource: StorageClass | undefined | null): boolean {
    if (!resource?.isDefault) {
      return false;
    }
    if (effectiveDefaults === null) {
      return true;
    }
    const name = resource.metadata?.name;
    if (!name) {
      return false;
    }
    return effectiveDefaults.get(resource.cluster ?? '') === name;
  }

  return (
    <ResourceListView
      title={t('Storage Classes')}
      headerProps={{
        noNamespaceFilter: true,
      }}
      resourceClass={StorageClass}
      columns={[
        'name',
        'cluster',
        {
          id: 'provisioner',
          label: t('Provisioner'),
          filterVariant: 'multi-select',
          getValue: storageClass => storageClass.provisioner,
        },
        {
          id: 'default',
          label: t('Default'),
          filterVariant: 'checkbox',
          getValue: resource => String(isEffectiveDefault(resource)),
          render: (resource: StorageClass) => (isEffectiveDefault(resource) ? t('Yes') : null),
          gridTemplate: 'auto',
        },
        {
          id: 'reclaimPolicy',
          label: t('Reclaim Policy'),
          filterVariant: 'multi-select',
          getValue: storageClass => storageClass.reclaimPolicy,
        },
        {
          id: 'volumeBindingMode',
          label: t('Volume Binding Mode'),
          filterVariant: 'multi-select',
          getValue: storageClass => storageClass.volumeBindingMode,
        },
        {
          id: 'allowVolumeExpansion',
          label: t('Allow Volume Expansion'),
          filterVariant: 'checkbox',
          getValue: storageClass => String(storageClass.allowVolumeExpansion ?? false),
          render: (storageClass: StorageClass) => {
            if (storageClass.allowVolumeExpansion === undefined) return null;
            return storageClass.allowVolumeExpansion ? t('Yes') : t('No');
          },
        },
        'labels',
        'age',
      ]}
    />
  );
}
