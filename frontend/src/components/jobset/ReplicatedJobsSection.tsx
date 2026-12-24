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
import type { KubeObjectInterface } from '../../lib/k8s/KubeObject';
import SectionBox from '../common/SectionBox';
import SimpleTable from '../common/SimpleTable';

interface ReplicatedJob {
  name: string;
  replicas?: number;
  template?: {
    spec?: {
      parallelism?: number;
      completions?: number;
      template?: {
        spec?: {
          containers?: { name: string; image?: string }[];
        };
      };
    };
  };
}

/**
 * Lists the replicated jobs of a JobSet.
 *
 * A JobSet keeps its pod templates under `spec.replicatedJobs[].template`
 * rather than `spec.template`, so the generic containers section has nothing
 * to show for it.
 *
 * @param props.resource - The JobSet to show the replicated jobs of.
 */
export default function ReplicatedJobsSection(props: { resource: KubeObjectInterface | null }) {
  const { resource } = props;
  const { t } = useTranslation(['glossary', 'translation']);
  const replicatedJobs: ReplicatedJob[] = resource?.spec?.replicatedJobs ?? [];

  if (replicatedJobs.length === 0) {
    return null;
  }

  return (
    <SectionBox title={t('glossary|Replicated Jobs')}>
      <SimpleTable
        data={replicatedJobs}
        columns={[
          {
            label: t('translation|Name'),
            getter: (job: ReplicatedJob) => job.name,
          },
          {
            label: t('glossary|Replicas'),
            // The API defaults replicas to 1 when unset.
            getter: (job: ReplicatedJob) => job.replicas ?? 1,
          },
          {
            label: t('translation|Parallelism'),
            getter: (job: ReplicatedJob) => job.template?.spec?.parallelism ?? '-',
          },
          {
            label: t('translation|Completions'),
            getter: (job: ReplicatedJob) => job.template?.spec?.completions ?? '-',
          },
          {
            label: t('glossary|Containers'),
            getter: (job: ReplicatedJob) =>
              (job.template?.spec?.template?.spec?.containers ?? [])
                .map(c => (c.image ? `${c.name} (${c.image})` : c.name))
                .join(', ') || '-',
          },
        ]}
      />
    </SectionBox>
  );
}
