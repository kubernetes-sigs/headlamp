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

import Alert from '@mui/material/Alert';
import AlertTitle from '@mui/material/AlertTitle';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import { useTheme } from '@mui/material/styles';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSelectedClusters } from '../../lib/k8s';
import { ApiError } from '../../lib/k8s/api/v2/ApiError';

export interface ClusterGroupErrorMessageProps {
  /**
   * Array of errors
   */
  errors?: ApiError[] | null;
  /** Failures to watch resources after loading the list. */
  watchErrors?: ApiError[];
}

export function ClusterGroupErrorMessage({ errors, watchErrors }: ClusterGroupErrorMessageProps) {
  const fetchErrors = new Set(errors);
  const messages = [...new Set([...fetchErrors, ...(watchErrors ?? [])])];

  return messages.map((error, i) => (
    <ErrorMessage
      error={error}
      watch={!fetchErrors.has(error)}
      key={`${error.stack ?? error.message}:${i}`}
    />
  ));
}

function ErrorMessage({ error, watch }: { error: ApiError; watch: boolean }) {
  const theme = useTheme();
  const { t } = useTranslation();
  const showClusterName = useSelectedClusters().length > 1;
  const [showMessage, setShowMessage] = useState(false);

  const defaultTitle = t('Failed to load resources');
  const forbiddenTitle = t("You don't have permissions to view this resource");
  const notFoundTitile = t('Resource not found');

  const isForbidden = error.status === 403;

  let title = defaultTitle;
  if (error.status === 404) {
    title = notFoundTitile;
  } else if (isForbidden) {
    title = forbiddenTitle;
  }

  if (watch) {
    const scope = [showClusterName ? error.cluster : undefined, error.namespace].filter(Boolean);

    return (
      <Alert severity="warning" sx={{ mb: 1 }}>
        {scope.length ? `${scope.join(' · ')} · ` : ''}
        {error.message}
      </Alert>
    );
  }

  const severity = isForbidden ? 'info' : 'warning';

  return (
    <Alert
      severity={severity}
      sx={{ mb: 1 }}
      action={
        <Button
          size="small"
          color={severity}
          onClick={() => setShowMessage(it => !it)}
          sx={{ whiteSpace: 'nowrap' }}
        >
          {showMessage ? t('Hide details') : t('Show details')}
        </Button>
      }
    >
      <AlertTitle
        sx={{
          mb: showMessage ? undefined : 0,
          color: theme.palette.text.primary,
        }}
      >
        {title}
      </AlertTitle>
      {showMessage && (
        <>
          {showClusterName ? <Box>Cluster: {error.cluster}</Box> : null}
          {error.message}
        </>
      )}
    </Alert>
  );
}
