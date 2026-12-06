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
import { useTranslation } from 'react-i18next';
import type Job from '../../lib/k8s/job';
import type { KubeJobPodFailurePolicyRule } from '../../lib/k8s/job';
import SectionBox from '../common/SectionBox';
import SimpleTable from '../common/SimpleTable';

export interface JobPodFailurePolicySectionProps {
  job: Job;
}

/**
 * The rules of a Job's pod failure policy, in the order they are checked. The first
 * rule that matches a failed pod decides what happens: fail the Job or the index,
 * ignore the failure, or count it towards the backoff limit.
 */
export default function JobPodFailurePolicySection({ job }: JobPodFailurePolicySectionProps) {
  const { t } = useTranslation(['glossary', 'translation']);
  const rules = job.spec?.podFailurePolicy?.rules ?? [];

  if (rules.length === 0) {
    return null;
  }

  function containerText(rule: KubeJobPodFailurePolicyRule) {
    if (!rule.onExitCodes) {
      return '-';
    }
    return rule.onExitCodes.containerName || t('translation|All containers');
  }

  function matchesText(rule: KubeJobPodFailurePolicyRule) {
    if (rule.onExitCodes) {
      const { operator, values = [] } = rule.onExitCodes;
      const codes = values.join(', ');
      if (operator === 'In') {
        return t('translation|Exit code is one of {{ codes }}', { codes });
      }
      if (operator === 'NotIn') {
        return t('translation|Exit code is not one of {{ codes }}', { codes });
      }
      return `${operator} ${codes}`;
    }

    // A pod matches when any of the listed conditions has the given status.
    return (
      <Box>
        {(rule.onPodConditions ?? []).map(condition => (
          <Box key={condition.type}>
            {t('translation|Pod condition {{ type }}: {{ status }}', {
              type: condition.type,
              status: condition.status ?? 'True',
            })}
          </Box>
        ))}
      </Box>
    );
  }

  return (
    <SectionBox title={t('glossary|Pod Failure Policy')}>
      <SimpleTable
        data={rules.map((rule, index) => ({ rule, order: index + 1 }))}
        columns={[
          {
            label: '#',
            getter: ({ order }) => order,
          },
          {
            label: t('translation|Action'),
            getter: ({ rule }) => rule.action,
          },
          {
            label: t('glossary|Container'),
            getter: ({ rule }) => containerText(rule),
          },
          {
            label: t('translation|Matches'),
            getter: ({ rule }) => matchesText(rule),
          },
        ]}
      />
    </SectionBox>
  );
}
