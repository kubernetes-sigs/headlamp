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
import { labelSelectorToQuery } from '../../lib/k8s';
import type { KubeTopologySpreadConstraint } from '../../lib/k8s/pod';
import { SectionBox } from '../common/SectionBox';
import SimpleTable from '../common/SimpleTable';

export interface TopologySpreadConstraintsSectionProps {
  constraints: KubeTopologySpreadConstraint[];
}

/**
 * The topology spread constraints of a pod: how the scheduler spreads the pods matched by
 * each constraint's label selector across the domains of its topology key.
 */
export default function TopologySpreadConstraintsSection({
  constraints,
}: TopologySpreadConstraintsSectionProps) {
  const { t } = useTranslation(['glossary', 'translation']);

  if (constraints.length === 0) {
    return null;
  }

  return (
    <SectionBox title={t('glossary|Topology Spread Constraints')}>
      <SimpleTable
        data={constraints}
        columns={[
          {
            label: t('translation|Topology Key'),
            getter: constraint => constraint.topologyKey,
          },
          {
            label: t('translation|Max Skew'),
            getter: constraint => constraint.maxSkew,
            gridTemplate: '0.5fr',
          },
          {
            label: t('translation|When Unsatisfiable'),
            getter: constraint => constraint.whenUnsatisfiable,
          },
          {
            label: t('glossary|Selector'),
            // An empty selector ({}) counts every pod in the namespace, while a missing
            // selector counts none, so tell the two apart.
            getter: constraint => {
              if (!constraint.labelSelector) {
                return '-';
              }
              return (
                labelSelectorToQuery(constraint.labelSelector) ||
                t('translation|All pods in the namespace')
              );
            },
          },
          {
            label: t('translation|Min Domains'),
            getter: constraint => constraint.minDomains ?? '-',
            gridTemplate: '0.5fr',
          },
        ]}
      />
    </SectionBox>
  );
}
