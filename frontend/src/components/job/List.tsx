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
import JobDuration from './JobDuration';
import JobSuspendButton from './JobSuspendButton';
import { jobSuspendKey } from './jobSuspendState';

const JOB_STATUS_STYLES: Record<string, { status: StatusLabelProps['status']; icon: string }> = {
  Complete: {
    status: 'success',
    icon: 'mdi:check-bold',
  },
  Failed: {
    status: 'error',
    icon: 'mdi:alert-outline',
  },
  Terminating: {
    status: 'warning',
    icon: 'mdi:alert-outline',
  },
  Suspended: {
    status: '',
    icon: 'mdi:pause',
  },
  FailureTarget: {
    status: 'error',
    icon: 'mdi:alert-outline',
  },
  SuccessCriteriaMet: {
    status: 'success',
    icon: 'mdi:check-bold',
  },
  Running: {
    status: 'success',
    icon: 'mdi:play-circle',
  },
};

// Matches kubectl pkg/printers/internalversion/printers.go printJob precedence:
// Complete > Failed > Terminating (deletionTimestamp) > Suspended > FailureTarget > SuccessCriteriaMet > Running.
function getJobStatusType(job: Job): keyof typeof JOB_STATUS_STYLES | null {
  const conditions = job?.status?.conditions;
  const hasTrueCondition = (type: string) =>
    Boolean(
      conditions?.some(
        ({ status, type: conditionType }: { status: string; type: string }) =>
          conditionType === type && status === 'True'
      )
    );

  if (hasTrueCondition('Complete')) {
    return 'Complete';
  }
  if (hasTrueCondition('Failed')) {
    return 'Failed';
  }
  if (job?.metadata?.deletionTimestamp) {
    return 'Terminating';
  }
  if (hasTrueCondition('Suspended')) {
    return 'Suspended';
  }
  if (hasTrueCondition('FailureTarget')) {
    return 'FailureTarget';
  }
  if (hasTrueCondition('SuccessCriteriaMet')) {
    return 'SuccessCriteriaMet';
  }
  if ((job?.status?.active ?? 0) > 0 || Boolean(job?.status?.startTime)) {
    return 'Running';
  }
  return null;
}

export function makeJobStatusValue(job: Job) {
  return getJobStatusType(job) ?? '-';
}

export function makeJobStatusLabel(job: Job) {
  const statusType = getJobStatusType(job);
  if (!statusType) {
    return null;
  }

  const tooltip = '';
  const conditionInfo = JOB_STATUS_STYLES[statusType];

  return (
    <LightTooltip title={tooltip} interactive>
      <Box display="inline">
        <StatusLabel status={conditionInfo.status as StatusLabelProps['status']}>
          <Icon aria-hidden="true" icon={conditionInfo.icon} width="1.2rem" height="1.2rem" />
          {statusType}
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
    return `${job.spec.completions}/${job.spec.parallelism}`;
  }

  function sortByCompletions(job1: Job, job2: Job) {
    const parallelismSorted = (job1.spec.parallelism ?? 0) - (job2.spec.parallelism ?? 0);
    if (parallelismSorted === 0) {
      return (job1.spec.completions ?? 0) - (job2.spec.completions ?? 0);
    }
    return parallelismSorted;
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
            if (duration >= 0) {
              return formatDuration(duration, { format: 'mini' });
            }
            return '-';
          },
          render: job => <JobDuration job={job} />,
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
