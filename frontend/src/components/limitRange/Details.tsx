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
import Typography from '@mui/material/Typography';
import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router';
import { LimitRange } from '../../lib/k8s/limitRange';
import { DetailsGrid } from '../common/Resource';
import { MetadataDictGrid } from '../common/Resource';

const hasEntries = (dict?: Record<string, string>) => Boolean(dict && Object.keys(dict).length > 0);

export function LimitRangeDetails(props: { name?: string; namespace?: string; cluster?: string }) {
  const params = useParams<{ namespace: string; name: string }>();
  const { name = params.name, namespace = params.namespace, cluster } = props;
  const { t } = useTranslation(['translation']);
  return (
    <DetailsGrid
      resourceType={LimitRange}
      name={name}
      namespace={namespace}
      cluster={cluster}
      withEvents
      extraInfo={item => {
        if (!item) {
          return null;
        }
        const limits = item.jsonData?.spec?.limits ?? [];
        return limits
          .filter(
            (limit: any) =>
              hasEntries(limit.default) ||
              hasEntries(limit.defaultRequest) ||
              hasEntries(limit.max) ||
              hasEntries(limit.min) ||
              hasEntries(limit.maxLimitRequestRatio)
          )
          .map((limit: any) => ({
            name: !limit.type
              ? t('translation|Limits')
              : limit.type === 'Container'
              ? t('translation|Container Limits')
              : t('translation|{{ type }} Limits', { type: limit.type }),
            value: (
              <>
                {hasEntries(limit.default) && (
                  <Box m={1}>
                    <Typography variant="h6">{t('translation|Default')}</Typography>
                    <MetadataDictGrid dict={limit.default} />
                  </Box>
                )}
                {hasEntries(limit.defaultRequest) && (
                  <Box m={1}>
                    <Typography variant="h6">{t('translation|Default Request')}</Typography>
                    <MetadataDictGrid dict={limit.defaultRequest} />
                  </Box>
                )}
                {hasEntries(limit.max) && (
                  <Box m={1}>
                    <Typography variant="h6">{t('translation|Max')}</Typography>
                    <MetadataDictGrid dict={limit.max} />
                  </Box>
                )}
                {hasEntries(limit.min) && (
                  <Box m={1}>
                    <Typography variant="h6">{t('translation|Min')}</Typography>
                    <MetadataDictGrid dict={limit.min} />
                  </Box>
                )}
                {hasEntries(limit.maxLimitRequestRatio) && (
                  <Box m={1}>
                    <Typography variant="h6">{t('translation|Max Limit/Request Ratio')}</Typography>
                    <MetadataDictGrid dict={limit.maxLimitRequestRatio} />
                  </Box>
                )}
              </>
            ),
          }));
      }}
    />
  );
}
