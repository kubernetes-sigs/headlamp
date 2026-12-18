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
import Button from '@mui/material/Button';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { setBackendToken } from '../../helpers/getHeadlampAPIHeaders';
import PasswordForm from '../common/PasswordForm';

const pairingPath = '/auth/headless-pairing';
const proofKey = 'headlamp-headless-browser-proof';

function savedProof(): string | null {
  try {
    return window.localStorage.getItem(proofKey);
  } catch {
    return null;
  }
}

function saveProof(proof: string | null) {
  try {
    if (proof === null) {
      window.localStorage.removeItem(proofKey);
    } else {
      window.localStorage.setItem(proofKey, proof);
    }
  } catch {
    // Pairing still works in this tab when browser storage is unavailable.
  }
}

export default function HeadlessBrowserGate({ children }: React.PropsWithChildren<{}>) {
  const { t } = useTranslation();
  const [state, setState] = useState<'checking' | 'pairing' | 'ready'>('checking');
  const [code, setCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const proof = savedProof();
    fetch(pairingPath, {
      headers: proof ? { 'X-HEADLAMP_BACKEND-TOKEN': proof } : undefined,
      cache: 'no-store',
      credentials: 'same-origin',
      redirect: 'error',
      signal: controller.signal,
    })
      .then(response => {
        if (response.headers.get('X-Headlamp-Headless-Pairing') !== '1') {
          setState('ready');
        } else if (response.status === 204 && proof) {
          setBackendToken(proof);
          setState('ready');
        } else {
          saveProof(null);
          setState('pairing');
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setState('ready');
        }
      });
    return () => controller.abort();
  }, []);

  async function pair() {
    const submittedCode = code.trim();
    setCode('');
    setFailed(false);
    setSubmitting(true);
    try {
      const response = await fetch(pairingPath, {
        method: 'POST',
        body: submittedCode,
        cache: 'no-store',
        credentials: 'same-origin',
        redirect: 'error',
      });
      if (!response.ok || response.headers.get('X-Headlamp-Headless-Pairing') !== '1') {
        setFailed(true);
        return;
      }
      const proof: unknown = await response.json();
      if (typeof proof !== 'string' || proof.length === 0) {
        setFailed(true);
        return;
      }
      saveProof(proof);
      setBackendToken(proof);
      setState('ready');
    } catch {
      setFailed(true);
    } finally {
      setSubmitting(false);
    }
  }

  if (state === 'ready') {
    return <>{children}</>;
  }

  if (state === 'checking') {
    return null;
  }

  return (
    <Box component="main" sx={{ maxWidth: 480, mx: 'auto', p: 3 }}>
      <Typography component="h1" variant="h5" gutterBottom>
        {t('Pair this browser with Headlamp')}
      </Typography>
      <Typography sx={{ mb: 2 }}>
        {t('Enter the one-time code shown in the terminal that started Headlamp.')}
      </Typography>
      <PasswordForm onSubmit={pair} style={{ display: 'grid', gap: 16 }}>
        <TextField
          label={t('Pairing code')}
          type="password"
          autoComplete="one-time-code"
          fullWidth
          value={code}
          onChange={event => setCode(event.target.value)}
          error={failed}
          helperText={failed ? t('Pairing failed. Check the code or restart Headlamp.') : undefined}
        />
        <Button type="submit" variant="contained" disabled={submitting || !code.trim()}>
          {t('Pair browser')}
        </Button>
      </PasswordForm>
    </Box>
  );
}
