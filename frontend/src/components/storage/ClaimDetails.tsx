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

import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router-dom';
import PersistentVolumeClaim, {
  type KubeTypedLocalObjectReference,
  type KubeTypedObjectReference,
} from '../../lib/k8s/persistentVolumeClaim';
import Link from '../common/Link';
import { ConditionsSection, DetailsGrid } from '../common/Resource';
import { StatusLabelByPhase } from './utils';

export function formatObjectReference(
  reference?: KubeTypedLocalObjectReference | KubeTypedObjectReference,
  fallbackNamespace?: string
) {
  if (!reference) {
    return '';
  }

  const apiGroup = reference.apiGroup ? `${reference.apiGroup}/` : '';
  const referenceNamespace =
    'namespace' in reference && reference.namespace ? reference.namespace : fallbackNamespace;
  const namespace = referenceNamespace ? ` (${referenceNamespace})` : '';

  return `${apiGroup}${reference.kind}/${reference.name}${namespace}`;
}

function formatResourceMap(resources?: Record<string, string>) {
  return Object.entries(resources ?? {})
    .map(([name, value]) => `${name}: ${value}`)
    .join(', ');
}

export function makePVCStatusLabel(item: PersistentVolumeClaim) {
  const status = item.status?.phase ?? '';
  return StatusLabelByPhase(status);
}

export default function VolumeClaimDetails(props: {
  name?: string;
  namespace?: string;
  cluster?: string;
}) {
  const params = useParams<{ namespace: string; name: string }>();
  const { name = params.name, namespace = params.namespace, cluster } = props;
  const { t } = useTranslation(['glossary', 'translation']);

  return (
    <DetailsGrid
      resourceType={PersistentVolumeClaim}
      name={name}
      namespace={namespace}
      cluster={cluster}
      withEvents
      extraInfo={item =>
        item && [
          {
            name: t('translation|Status'),
            value: makePVCStatusLabel(item),
          },
          {
            name: t('Volume'),
            value: item.spec?.volumeName ? (
              <Link
                routeName="persistentVolume"
                params={{ name: item.spec.volumeName }}
                activeCluster={item.cluster}
                tooltip
              >
                {item.spec.volumeName}
              </Link>
            ) : (
              ''
            ),
            hide: !item.spec?.volumeName,
          },
          {
            name: t('Requested'),
            value: item.spec?.resources?.requests?.storage,
            hide: !item.spec?.resources?.requests?.storage,
          },
          {
            name: t('Capacity'),
            // Only what the bound volume reports. Before that, Requested is the only size there is.
            value: item.status?.capacity?.storage,
            hide: value => !value,
          },
          {
            name: t('Access Modes'),
            value: (item.status?.accessModes ?? item.spec?.accessModes ?? []).join(', '),
            hide: value => !value,
          },
          {
            name: t('Volume Mode'),
            value: item.spec?.volumeMode,
            hide: !item.spec?.volumeMode,
          },
          {
            name: t('Storage Class'),
            value: item.spec?.storageClassName ? (
              <Link
                routeName="storageClass"
                params={{ name: item.spec.storageClassName }}
                activeCluster={item.cluster}
                tooltip
              >
                {item.spec.storageClassName}
              </Link>
            ) : (
              ''
            ),
            hide: !item.spec?.storageClassName,
          },
          {
            name: t('translation|Volume Attributes Class'),
            value: item.spec?.volumeAttributesClassName ? (
              <Link
                routeName="volumeAttributesClass"
                params={{ name: item.spec.volumeAttributesClassName }}
                activeCluster={item.cluster}
                tooltip
              >
                {item.spec.volumeAttributesClassName}
              </Link>
            ) : (
              ''
            ),
            hide: !item.spec?.volumeAttributesClassName,
          },
          {
            // Only while the volume has not switched to the requested class yet.
            name: t('translation|Current Volume Attributes Class'),
            value: item.status?.currentVolumeAttributesClassName,
            hide:
              !item.status?.currentVolumeAttributesClassName ||
              item.status.currentVolumeAttributesClassName === item.spec?.volumeAttributesClassName,
          },
          {
            name: t('translation|Volume Attributes Class Change'),
            value: item.status?.modifyVolumeStatus
              ? `${item.status.modifyVolumeStatus.targetVolumeAttributesClassName ?? '-'} (${
                  item.status.modifyVolumeStatus.status
                })`
              : '',
            hide: !item.status?.modifyVolumeStatus,
          },
          {
            name: t('Source'),
            value: formatObjectReference(
              item.spec?.dataSourceRef ?? item.spec?.dataSource,
              item.metadata?.namespace
            ),
            hide: value => !value,
          },
          {
            name: t('Allocated'),
            value: formatResourceMap(item.status?.allocatedResources),
            hide: value => !value,
          },
          {
            name: t('Resize Status'),
            value: formatResourceMap(item.status?.allocatedResourceStatuses),
            hide: value => !value,
          },
        ]
      }
      extraSections={item =>
        // A claim only reports conditions at times, for example during a resize.
        item?.status?.conditions?.length
          ? [
              {
                id: 'headlamp.persistentvolumeclaim-conditions',
                section: (
                  <ConditionsSection
                    resource={item.jsonData}
                    showLastUpdate={false}
                    showLastProbe
                  />
                ),
              },
            ]
          : []
      }
    />
  );
}
