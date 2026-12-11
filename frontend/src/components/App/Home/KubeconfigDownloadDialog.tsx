/*
 * Copyright 2026 The Kubernetes Authors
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
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';
import Link from '@mui/material/Link';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../../../lib/k8s/api/v2/ApiError';
import { clusterFetch } from '../../../lib/k8s/api/v2/fetch';

/** Where to get the kubectl plugin that the downloaded kubeconfig signs in with. */
export const KUBELOGIN_URL = 'https://github.com/int128/kubelogin';

export interface KubeconfigDownloadDialogProps {
  /** Whether the dialog is open. */
  open: boolean;
  /** Name of the cluster to download a kubeconfig for. */
  cluster: string;
  /** Called when the dialog is closed, after downloading or cancelling. */
  onClose: () => void;
}

/** Saves text as a file through a temporary link. */
function saveFile(text: string, fileName: string) {
  const blob = new Blob([text], { type: 'application/yaml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const element = document.createElement('a');

  element.href = url;
  element.download = fileName;
  element.style.display = 'none';

  document.body.appendChild(element);
  element.click();
  document.body.removeChild(element);
  URL.revokeObjectURL(url);
}

/**
 * Dialog for downloading a kubeconfig that sends kubectl requests through Headlamp, signed in
 * with the user's own OIDC account. The kubeconfig needs the kubelogin kubectl plugin.
 */
export default function KubeconfigDownloadDialog({
  open,
  cluster,
  onClose,
}: KubeconfigDownloadDialogProps) {
  const { t } = useTranslation(['translation']);
  const [downloading, setDownloading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (open) {
      setError(null);
    }
  }, [open]);

  async function handleDownload() {
    setDownloading(true);
    setError(null);
    try {
      const response = await clusterFetch('kubeconfig', { cluster });
      saveFile(await response.text(), `${cluster}-kubeconfig.yaml`);
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setError(
          t('translation|Sign in to this cluster in Headlamp first, then download the kubeconfig.')
        );
      } else if (err instanceof ApiError && err.status === 409) {
        setError(
          t(
            'translation|Headlamp must be served over HTTPS to download a kubeconfig, because kubectl sends credentials only over HTTPS.'
          )
        );
      } else {
        setError(
          t('translation|Failed to download the kubeconfig: {{ error }}', {
            error: (err as Error).message,
          })
        );
      }
    } finally {
      setDownloading(false);
    }
  }

  return (
    <Dialog open={open} onClose={downloading ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle>
        {t('translation|Download kubeconfig for {{ cluster }}', { cluster })}
      </DialogTitle>
      <DialogContent>
        <DialogContentText>
          {t(
            'translation|kubectl sends requests made with this kubeconfig through Headlamp. You sign in with your own account, so you have the same permissions as in Headlamp.'
          )}
        </DialogContentText>
        <Alert severity="info" sx={{ mt: 2 }}>
          {t(
            'translation|This kubeconfig needs the kubelogin kubectl plugin (kubectl oidc-login). Install it before you use the file.'
          )}{' '}
          <Link href={KUBELOGIN_URL} target="_blank" rel="noopener noreferrer">
            {t('translation|Install kubelogin')}
          </Link>
        </Alert>
        {error && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {error}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button variant="contained" color="secondary" onClick={onClose} disabled={downloading}>
          {t('translation|Cancel')}
        </Button>
        <Button variant="contained" onClick={handleDownload} disabled={downloading}>
          {t('translation|Download')}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
