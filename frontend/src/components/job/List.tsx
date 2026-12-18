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
import Box from '@mui/material/Box';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../../lib/k8s/api/v2/ApiError';
import { KubeContainer } from '../../lib/k8s/cluster';
import Job from '../../lib/k8s/job';
import { formatDuration } from '../../lib/util';
import { useNamespaces } from '../../redux/filterSlice';
import { CreateResourceButton } from '../common';
import { StatusLabel } from '../common/Label';
import { StatusLabelProps } from '../common/Label';
import ResourceListView from '../common/Resource/ResourceListView';
import { SimpleTableProps } from '../common/SimpleTable';
import LightTooltip from '../common/Tooltip/TooltipLight';
import JobSuspendButton from './JobSuspendButton';
import { jobSuspendKey } from './jobSuspendState';

export function makeJobStatusValue(job: Job) {
  if (!job?.status?.conditions) {
    return '-';
  }
  const conditionOptions = ['Failed', 'Complete', 'Suspended'];

  const condition = job.status.conditions.find(
    ({ status, type }: { status: string; type: string }) =>
      conditionOptions.includes(type) && status === 'True'
  );

  if (!condition) {
    return '-';
  }

  return condition.type;
}

export function makeJobStatusLabel(job: Job) {
  if (!job?.status?.conditions) {
    return null;
  }

  const conditionOptions = {
    Failed: {
      status: 'error',
      icon: 'mdi:alert-outline',
    },
    Complete: {
      status: 'success',
      icon: 'mdi:check-bold',
    },
    Suspended: {
      status: '',
      icon: 'mdi:pause',
    },
  };

  const condition = job.status.conditions.find(
    ({ status, type }: { status: string; type: string }) =>
      type in conditionOptions && status === 'True'
  );

  if (!condition) {
    return null;
  }

  const tooltip = '';

  const conditionInfo = conditionOptions[(condition.type as 'Complete' | 'Failed') || 'Suspended'];

  return (
    <LightTooltip title={tooltip} interactive>
      <Box display="inline">
        <StatusLabel status={conditionInfo.status as StatusLabelProps['status']}>
          <Icon aria-hidden="true" icon={conditionInfo.icon} width="1.2rem" height="1.2rem" />
          {condition.type}
        </StatusLabel>
      </Box>
    </LightTooltip>
  );
}

export default function JobsList() {
  const {
    items: jobs,
    errors,
    watchErrors,
    hasCompleteSnapshot,
  } = Job.useList({
    namespace: useNamespaces(),
  });
  return (
    <JobsListRenderer
      jobs={jobs}
      errors={errors}
      watchErrors={watchErrors}
      hasCompleteSnapshot={hasCompleteSnapshot}
      reflectTableInURL
    />
  );
}

export interface JobsListRendererProps {
  jobs: Job[] | null;
  errors?: ApiError[] | null;
  watchErrors?: ApiError[];
  hasCompleteSnapshot?: boolean;
  hideColumns?: 'namespace'[];
  reflectTableInURL?: SimpleTableProps['reflectInURL'];
  noNamespaceFilter?: boolean;
  enableRowActions?: boolean;
  enableRowSelection?: boolean;
  hideCreateButton?: boolean;
}

export function JobsListRenderer(props: JobsListRendererProps) {
  const {
    jobs,
    errors,
    watchErrors,
    hasCompleteSnapshot,
    hideColumns = [],
    reflectTableInURL = 'jobs',
    noNamespaceFilter,
    enableRowActions,
    enableRowSelection,
    hideCreateButton,
  } = props;
  const { t } = useTranslation(['glossary', 'translation']);

  function getCompletions(job: Job) {
    if (!job.spec && !job.status) {
      return '-';
    }
    const succeeded = job.status?.succeeded ?? 0;
    if (job.spec?.completions === undefined && job.spec?.parallelism !== undefined) {
      return `${succeeded}`;
    }
    const completions = job.spec?.completions ?? 1;
    return `${succeeded}/${completions}`;
  }

  function sortByCompletions(job1: Job, job2: Job) {
    const succeeded1 = job1.status?.succeeded ?? 0;
    const succeeded2 = job2.status?.succeeded ?? 0;
    if (succeeded1 !== succeeded2) {
      return succeeded1 - succeeded2;
    }
    const completions1 = job1.spec?.completions ?? 1;
    const completions2 = job2.spec?.completions ?? 1;
    return completions1 - completions2;
  }

  return (
    <ResourceListView
      title={t('Jobs')}
      headerProps={{
        noNamespaceFilter,
        titleSideActions: hideCreateButton
          ? []
          : [<CreateResourceButton resourceClass={Job} key="create-job-button" />],
      }}
      hideColumns={hideColumns}
      errors={errors}
      watchErrors={watchErrors}
      hasCompleteSnapshot={hasCompleteSnapshot}
      columns={[
        'name',
        'namespace',
        'cluster',
        {
          id: 'completions',
          label: t('Completions'),
          gridTemplate: 'min-content',
          disableFiltering: true,
          getValue: job => getCompletions(job),
          sort: sortByCompletions,
        },
        {
          id: 'conditions',
          label: t('translation|Conditions'),
          filterVariant: 'multi-select',
          gridTemplate: 'min-content',
          getValue: job => makeJobStatusValue(job),
          render: job => makeJobStatusLabel(job),
        },
        {
          id: 'duration',
          label: t('translation|Duration'),
          gridTemplate: 'min-content',
          getValue: job => {
            const duration = job.getDuration();
            if (duration > 0) {
              return formatDuration(duration, { format: 'mini' });
            }
            return '-';
          },
          sort: (job1, job2) => job1.getDuration() - job2.getDuration(),
        },
        {
          id: 'containers',
          label: t('Containers'),
          getValue: job =>
            job
              .getContainers()
              .map(c => c.name)
              .join(''),
          render: job => {
            const containerNames = job.getContainers().map((c: KubeContainer) => c.name);
            const containerTooltip = containerNames.join('\n');
            const containerText = containerNames.join(', ');
            return (
              <LightTooltip title={containerTooltip} interactive>
                {containerText}
              </LightTooltip>
            );
          },
        },
        {
          id: 'images',
          label: t('Images'),
          gridTemplate: 'auto',
          getValue: job =>
            job
              .getContainers()
              .map(c => c.image)
              .join(''),
          render: job => {
            const containerImages = job.getContainers().map((c: KubeContainer) => c.image);
            const containerTooltip = containerImages.join('\n');
            const containerText = containerImages.join(', ');
            return (
              <LightTooltip title={containerTooltip} interactive>
                {containerText}
              </LightTooltip>
            );
          },
        },
        'labels',
        'age',
      ]}
      data={jobs}
      actions={[
        {
          id: 'suspend',
          action: ({ item, closeMenu }) => (
            <JobSuspendButton
              key={jobSuspendKey(item)}
              item={item}
              buttonStyle="menu"
              afterConfirm={closeMenu}
            />
          ),
        },
      ]}
      reflectInURL={reflectTableInURL}
      id="headlamp-jobs"
      enableRowActions={enableRowActions}
      enableRowSelection={enableRowSelection}
    />
  );
}
