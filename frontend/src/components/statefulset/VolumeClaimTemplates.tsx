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
import { Fragment } from 'react';
import { useTranslation } from 'react-i18next';
import PersistentVolumeClaim from '../../lib/k8s/persistentVolumeClaim';
import StatefulSet from '../../lib/k8s/statefulSet';
import LabelListItem from '../common/LabelListItem';
import Link from '../common/Link';
import SectionBox from '../common/SectionBox';
import SimpleTable from '../common/SimpleTable';
import { makePVCStatusLabel } from '../storage/ClaimDetails';

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Returns the claims the StatefulSet controller created from a template, sorted by
 * ordinal. The controller names them `<template>-<statefulset>-<ordinal>` and keeps
 * them after a scale down unless the retention policy deletes them, so they are matched
 * by name rather than by the current replica count.
 */
export function claimsForTemplate(
  claims: PersistentVolumeClaim[],
  templateName: string,
  statefulSetName: string
) {
  const pattern = new RegExp(
    `^${escapeRegExp(templateName)}-${escapeRegExp(statefulSetName)}-(\\d+)$`
  );

  return claims
    .flatMap(claim => {
      const match = pattern.exec(claim.getName());
      return match ? [{ claim, ordinal: Number(match[1]) }] : [];
    })
    .sort((a, b) => a.ordinal - b.ordinal)
    .map(({ claim }) => claim);
}

/**
 * The claims each replica gets from `spec.volumeClaimTemplates`, with the claims the
 * controller created from each template.
 */
export function VolumeClaimTemplatesSection(props: { statefulSet: StatefulSet }) {
  const { statefulSet } = props;
  const { t } = useTranslation(['translation', 'glossary']);
  const templates = statefulSet.spec?.volumeClaimTemplates ?? [];
  const { items: claims } = PersistentVolumeClaim.useList({
    namespace: statefulSet.getNamespace(),
    cluster: statefulSet.cluster,
  });

  if (templates.length === 0) {
    return null;
  }

  return (
    <SectionBox title={t('translation|Volume Claim Templates')}>
      <SimpleTable
        data={templates}
        columns={[
          {
            label: t('translation|Name'),
            getter: template => template.metadata?.name,
          },
          {
            label: t('glossary|Storage Class'),
            getter: template => {
              const name = template.spec?.storageClassName;
              if (!name) {
                return '-';
              }
              return (
                <Link
                  routeName="storageClass"
                  params={{ name }}
                  activeCluster={statefulSet.cluster}
                >
                  {name}
                </Link>
              );
            },
          },
          {
            label: t('glossary|Access Modes'),
            getter: template =>
              template.spec?.accessModes?.length ? (
                <LabelListItem labels={template.spec.accessModes} />
              ) : (
                '-'
              ),
          },
          {
            label: t('translation|Requested Storage'),
            getter: template => template.spec?.resources?.requests?.storage ?? '-',
          },
          {
            label: t('glossary|Volume Mode'),
            getter: template => template.spec?.volumeMode ?? '-',
          },
          {
            label: t('glossary|Persistent Volume Claims'),
            getter: template => {
              const templateClaims = claimsForTemplate(
                claims ?? [],
                template.metadata?.name ?? '',
                statefulSet.getName()
              );
              if (templateClaims.length === 0) {
                return '-';
              }
              // Names and status labels in two columns, so the labels line up
              // whatever the length of the claim names.
              return (
                <Box
                  sx={{
                    display: 'grid',
                    gridTemplateColumns: 'max-content max-content',
                    columnGap: 2,
                    rowGap: 1,
                    alignItems: 'center',
                  }}
                >
                  {templateClaims.map(claim => (
                    <Fragment key={claim.getName()}>
                      <Link kubeObject={claim}>{claim.getName()}</Link>
                      <Box>{makePVCStatusLabel(claim)}</Box>
                    </Fragment>
                  ))}
                </Box>
              );
            },
          },
        ]}
      />
    </SectionBox>
  );
}
