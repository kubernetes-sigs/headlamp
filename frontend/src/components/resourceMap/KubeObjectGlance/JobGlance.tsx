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

import { Box } from '@mui/system';
import { useTranslation } from 'react-i18next';
import { KubeCondition } from '../../../lib/k8s/cluster';
import type Job from '../../../lib/k8s/job';
import { StatusLabel } from '../../common/Label';

export function JobGlance({ job }: { job: Job }) {
  const { t } = useTranslation();
  const succeeded = job.status?.succeeded ?? 0;
  const completions = job.spec?.completions ?? 1;
  const failed = job.status?.failed ?? 0;

  return (
    <Box display="flex" gap={1} alignItems="center" mt={2} flexWrap="wrap" key="job">
      <StatusLabel status="">
        {t('Completions')}: {succeeded}/{completions}
      </StatusLabel>
      {failed > 0 && (
        <StatusLabel status="">
          {t('Failed')}: {failed}
        </StatusLabel>
      )}
      {job.status?.conditions?.map((condition: KubeCondition, index: number) => (
        <StatusLabel status="" key={`${condition.type}-${index}`}>
          {condition.type}
        </StatusLabel>
      ))}
    </Box>
  );
}
