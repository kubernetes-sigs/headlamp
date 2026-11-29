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

import React from 'react';
import { useTranslation } from 'react-i18next';
import Job, { KubeJobPodFailurePolicyRule } from '../../lib/k8s/job';
import SectionBox from '../common/SectionBox';
import SimpleTable from '../common/SimpleTable';

/** Renders one rule's match criteria as plain text, e.g. `container "main", exit codes In [42]`. */
export function describePodFailurePolicyMatch(rule: KubeJobPodFailurePolicyRule): string {
  const parts: string[] = [];
  const { onExitCodes, onPodConditions } = rule;

  if (onExitCodes) {
    const container = onExitCodes.containerName ? `container "${onExitCodes.containerName}", ` : '';
    parts.push(
      `${container}exit codes ${onExitCodes.operator} [${(onExitCodes.values || []).join(', ')}]`
    );
  }

  if (onPodConditions?.length) {
    const conditions = onPodConditions
      .map(condition =>
        condition.status ? `${condition.type} = ${condition.status}` : condition.type
      )
      .join(', ');
    parts.push(`pod conditions: ${conditions}`);
  }

  return parts.join('; ');
}

export default function PodFailurePolicySection(props: { job: Job }) {
  const { job } = props;
  const { t } = useTranslation(['glossary', 'translation']);
  const rules = job.spec?.podFailurePolicy?.rules;

  if (!rules?.length) {
    return null;
  }

  const rows = rules.map((rule, index) => ({
    index: index + 1,
    action: rule.action,
    matches: describePodFailurePolicyMatch(rule) || '-',
  }));

  return (
    <SectionBox title={t('translation|Pod Failure Policy')}>
      <SimpleTable
        data={rows}
        columns={[
          {
            label: '#',
            datum: 'index',
          },
          {
            label: t('translation|Action'),
            datum: 'action',
          },
          {
            label: t('translation|Matches'),
            datum: 'matches',
          },
        ]}
      />
    </SectionBox>
  );
}
