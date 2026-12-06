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
import Chip from '@mui/material/Chip';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import Typography from '@mui/material/Typography';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { KubeObject } from '../../../lib/k8s/KubeObject';
import type { RevisionInfo } from '../../../lib/k8s/rollback';
import { registerIdentityQueryClient } from '../../../lib/queryClient';
import { DateLabel } from '../Label';
import SectionBox from '../SectionBox';

interface RevisionHistorySectionProps {
  /** The resource to show revision history for */
  resource: KubeObject;
}

/**
 * Helper to extract revision history from a resource that supports it.
 */
function getRevisionHistoryFn(resource: KubeObject): (() => Promise<RevisionInfo[]>) | undefined {
  if ('getRevisionHistory' in resource && typeof resource.getRevisionHistory === 'function') {
    return () => (resource as any).getRevisionHistory();
  }
  return undefined;
}

/**
 * RevisionHistorySection shows a table of revision history for rollbackable resources.
 * Displays revision number, creation date, container images, and current status.
 *
 * This is added as an extraSection on Deployment, DaemonSet, and StatefulSet details pages.
 */
export default function RevisionHistorySection(props: RevisionHistorySectionProps) {
  const { resource } = props;
  const { t } = useTranslation(['translation']);

  const queryClient = useQueryClient();
  // The history depends on what the current user may read, so it is dropped when
  // their identity changes.
  useEffect(() => registerIdentityQueryClient(queryClient), [queryClient]);

  const getHistory = getRevisionHistoryFn(resource);
  const cluster = resource.cluster;
  const uid = resource.metadata?.uid;
  const {
    data: revisions = [],
    isLoading: loading,
    error: queryError,
  } = useQuery({
    queryKey: ['revisionHistory', cluster, uid, resource.metadata?.resourceVersion],
    queryFn: () => getHistory!(),
    enabled: !!getHistory,
    // Keep showing this resource's history while the one for its newer version loads.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === cluster && previousQuery?.queryKey[2] === uid
        ? previous
        : undefined,
  });
  const error = queryError
    ? queryError instanceof Error
      ? queryError.message
      : String(queryError)
    : null;

  if (!getHistory) {
    return null;
  }

  return (
    <SectionBox title={t('translation|Revision History')}>
      {loading && (
        <Typography variant="body2" color="text.secondary" sx={{ py: 2 }}>
          {t('translation|Loading revision history…')}
        </Typography>
      )}
      {error && (
        <Typography variant="body2" color="error" sx={{ py: 2 }}>
          {t('translation|Failed to load revision history: {{ error }}', { error })}
        </Typography>
      )}
      {!loading && !error && revisions.length === 0 && (
        <Typography variant="body2" color="text.secondary" sx={{ py: 2 }}>
          {t('translation|No revision history available.')}
        </Typography>
      )}
      {!loading && !error && revisions.length > 0 && (
        <TableContainer>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>{t('translation|Revision')}</TableCell>
                <TableCell>{t('translation|Created')}</TableCell>
                <TableCell>{t('translation|Images')}</TableCell>
                <TableCell>{t('translation|Status')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {revisions.map(rev => (
                <TableRow key={rev.revision}>
                  <TableCell>
                    <Typography variant="body2">{rev.revision}</Typography>
                  </TableCell>
                  <TableCell>
                    <DateLabel date={rev.createdAt} />
                  </TableCell>
                  <TableCell>
                    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
                      {rev.images.map((img, i) => (
                        <Typography key={i} variant="body2" sx={{ fontFamily: 'monospace' }}>
                          {img}
                        </Typography>
                      ))}
                    </Box>
                  </TableCell>
                  <TableCell>
                    {rev.isCurrent ? (
                      <Chip
                        label={t('translation|Current')}
                        size="small"
                        color="primary"
                        variant="outlined"
                      />
                    ) : (
                      <Typography variant="body2" color="text.secondary">
                        {t('translation|Previous')}
                      </Typography>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      )}
    </SectionBox>
  );
}
