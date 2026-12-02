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
import { matchExpressionSimplifier } from '../../lib/k8s';
import PersistentVolume, { KubeClaimRef } from '../../lib/k8s/persistentVolume';
import type { NodeSelectorRequirement, NodeSelectorTerm } from '../../lib/k8s/resourceClaim';
import Link from '../common/Link';
import { DetailsGrid, metadataStyles } from '../common/Resource';
import { StatusLabelByPhase } from './utils';

export function makePVStatusLabel(item: PersistentVolume) {
  const status = item.status?.phase ?? '';
  return StatusLabelByPhase(status);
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

// Node selectors spell the numeric operators Gt and Lt, while label selectors
// spell them GreaterThan and LessThan.
const NODE_SELECTOR_OPERATORS: Record<string, string> = { Gt: 'GreaterThan', Lt: 'LessThan' };

function nodeSelectorRequirements(requirements: NodeSelectorRequirement[] = []): string[] {
  return (
    matchExpressionSimplifier(
      requirements.map(requirement => ({
        key: requirement.key,
        operator: NODE_SELECTOR_OPERATORS[requirement.operator] ?? requirement.operator,
        values: requirement.values ?? [],
      }))
    ) || []
  );
}

function NodeSelectorTerms(props: { terms: NodeSelectorTerm[] }) {
  // A node qualifies if it matches any term, and every requirement in that term.
  return (
    <Stack spacing={1}>
      {props.terms.map((term, index) => (
        <div key={index}>
          {[
            ...nodeSelectorRequirements(term.matchExpressions),
            ...nodeSelectorRequirements(term.matchFields),
          ].map(requirement => (
            <Typography
              key={requirement}
              display="inline-block"
              sx={theme => ({ ...metadataStyles(theme), whiteSpace: 'normal' })}
            >
              {requirement}
            </Typography>
          ))}
        </div>
      ))}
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
            name: t('translation|Volume Attributes Class'),
            value: spec?.volumeAttributesClassName ? (
              <Link
                routeName="volumeAttributesClass"
                params={{ name: spec.volumeAttributesClassName }}
                activeCluster={item.cluster}
                tooltip
              >
                {spec.volumeAttributesClassName}
              </Link>
            ) : (
              ''
            ),
            hide: !spec?.volumeAttributesClassName,
          },
          {
            name: t('Mount Options'),
            value: spec?.mountOptions?.join(', '),
            hide: !spec?.mountOptions?.length,
          },
          {
            name: t('translation|Node Affinity'),
            value: (
              <NodeSelectorTerms terms={spec?.nodeAffinity?.required?.nodeSelectorTerms ?? []} />
            ),
            hide: !spec?.nodeAffinity?.required?.nodeSelectorTerms?.length,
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
