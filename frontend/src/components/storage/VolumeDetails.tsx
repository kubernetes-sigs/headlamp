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

import Box from '@mui/material/Box';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router-dom';
import PersistentVolume, { KubeClaimRef } from '../../lib/k8s/persistentVolume';
import Link from '../common/Link';
import { PhaseLabel } from '../common/PhaseLabel';
import { DetailsGrid, metadataStyles } from '../common/Resource';

/**
 * Released is the normal state of a Retain volume after its claim is
 * deleted, and Available/Pending are transient; only Failed is an error.
 */
export function makePVStatusLabel(item: PersistentVolume) {
  const status = item.status?.phase ?? '';
  return (
    <PhaseLabel
      phase={status}
      successPhase="Bound"
      warningPhases={['Pending', 'Available', 'Released']}
    />
  );
}

function renderClaimRef(claimRef: KubeClaimRef, cluster?: string): ReactNode {
  if (claimRef.kind === 'PersistentVolumeClaim' && claimRef.name && claimRef.namespace) {
    return (
      <Link
        routeName="persistentVolumeClaim"
        params={{ namespace: claimRef.namespace, name: claimRef.name }}
        activeCluster={cluster}
        tooltip
      >
        {`${claimRef.namespace}/${claimRef.name}`}
      </Link>
    );
  }
  if (claimRef.name) {
    return `${claimRef.namespace ? `${claimRef.namespace}/` : ''}${claimRef.name}`;
  }
  return '';
}

function isEmptyValue(value: unknown) {
  return value === undefined || value === null || value === '';
}

/**
 * Lists the fields of a volume source as "field: value" strings, the way
 * `kubectl describe pv` lists them under Source. Nested maps and references
 * (CSI volumeAttributes, secret refs) are flattened one level, lists are joined.
 */
export function volumeSourceFields(source: unknown): string[] {
  if (!source || typeof source !== 'object') {
    return [];
  }

  const fields: string[] = [];
  for (const [key, value] of Object.entries(source)) {
    if (isEmptyValue(value)) {
      continue;
    }
    if (Array.isArray(value)) {
      const items = value.filter(item => !isEmptyValue(item) && typeof item !== 'object');
      if (items.length > 0) {
        fields.push(`${key}: ${items.join(', ')}`);
      }
    } else if (typeof value === 'object') {
      for (const [subKey, subValue] of Object.entries(value)) {
        if (!isEmptyValue(subValue) && typeof subValue !== 'object') {
          fields.push(`${key}.${subKey}: ${subValue}`);
        }
      }
    } else {
      fields.push(`${key}: ${value}`);
    }
  }
  return fields;
}

export function VolumeSource(props: { volume: PersistentVolume }) {
  const { volume } = props;
  const sourceType = volume.getSourceType();
  if (!sourceType) {
    return null;
  }

  const fields = volumeSourceFields(volume.spec?.[sourceType]);
  return (
    <Stack spacing={1}>
      <span>{sourceType}</span>
      {fields.length > 0 && (
        <Box sx={{ display: 'flex', flexWrap: 'wrap', rowGap: 0.5 }}>
          {fields.map(field => (
            <Typography
              key={field}
              sx={theme => ({ ...metadataStyles(theme), whiteSpace: 'normal' })}
            >
              {field}
            </Typography>
          ))}
        </Box>
      )}
    </Stack>
  );
}

export default function VolumeDetails(props: { name?: string; cluster?: string }) {
  const params = useParams<{ name: string }>();
  const { name = params.name, cluster } = props;
  const { t } = useTranslation(['glossary', 'translation']);

  return (
    <DetailsGrid
      resourceType={PersistentVolume}
      name={name}
      cluster={cluster}
      withEvents
      extraInfo={item => {
        if (!item) return [];
        const { spec, status } = item;
        const claimRef = spec?.claimRef;
        const sourceType = item.getSourceType();

        return [
          {
            name: t('translation|Status'),
            value: makePVStatusLabel(item),
          },
          {
            name: t('Capacity'),
            value: spec?.capacity?.storage,
          },
          {
            name: t('Access Modes'),
            value: spec?.accessModes?.join(', '),
            hide: !spec?.accessModes?.length,
          },
          {
            name: t('Volume Mode'),
            value: spec?.volumeMode,
            hide: !spec?.volumeMode,
          },
          {
            name: t('Reclaim Policy'),
            value: spec?.persistentVolumeReclaimPolicy,
            hide: !spec?.persistentVolumeReclaimPolicy,
          },
          {
            name: t('Storage Class'),
            value: spec?.storageClassName ? (
              <Link
                routeName="storageClass"
                params={{ name: spec.storageClassName }}
                activeCluster={item.cluster}
                tooltip
              >
                {spec.storageClassName}
              </Link>
            ) : (
              ''
            ),
            hide: !spec?.storageClassName,
          },
          {
            name: t('Claim'),
            value: claimRef ? renderClaimRef(claimRef, item.cluster) : '',
            hide: !claimRef,
          },
          {
            name: t('Source'),
            value: <VolumeSource volume={item} />,
            hide: !sourceType,
          },
          {
            name: t('translation|Reason'),
            value: status?.reason,
            hide: !status?.reason,
          },
          {
            name: t('translation|Message'),
            value: status?.message,
            hide: !status?.message,
          },
        ];
      }}
    />
  );
}
