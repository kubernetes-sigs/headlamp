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
import type Secret from '../../../lib/k8s/secret';
import { StatusLabel } from '../../common/Label';

/**
 * Preview a Secret without rendering any of its values.
 * List views may only send a dataCount; fall back to the number of data keys.
 */
export function SecretGlance({ secret }: { secret: Secret }) {
  const { t } = useTranslation();
  const row = secret.jsonData as (typeof secret.jsonData & { dataCount?: number }) | undefined;
  const keyCount = row?.dataCount ?? Object.keys(secret.data ?? {}).length;

  return (
    <Box display="flex" gap={1} alignItems="center" mt={2} flexWrap="wrap" key="secret">
      {secret.type && (
        <StatusLabel status="">
          {t('translation|Type')}: {secret.type}
        </StatusLabel>
      )}
      <StatusLabel status="">
        {t('translation|Data')}: {keyCount}
      </StatusLabel>
    </Box>
  );
}
