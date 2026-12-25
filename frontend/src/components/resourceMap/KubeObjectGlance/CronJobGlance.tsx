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
import type CronJob from '../../../lib/k8s/cronJob';
import { StatusLabel } from '../../common/Label';

export function CronJobGlance({ cronJob }: { cronJob: CronJob }) {
  const { t } = useTranslation();
  const schedule = cronJob.spec?.schedule;
  const active = cronJob.status?.active?.length || 0;

  return (
    <Box display="flex" gap={1} alignItems="center" mt={2} flexWrap="wrap" key="cronjob">
      {schedule && (
        <StatusLabel status="">
          {t('Schedule')}: {schedule}
        </StatusLabel>
      )}
      {cronJob.spec?.suspend && <StatusLabel status="">{t('translation|Suspend')}</StatusLabel>}
      <StatusLabel status="">
        {t('translation|Active')}: {active}
      </StatusLabel>
    </Box>
  );
}
