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
import Button from '@mui/material/Button';
import Grid from '@mui/material/Grid';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { FormEvent, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useClustersConf, useSelectedClusters } from '../../lib/k8s';
import Loader from '../common/Loader';
import { PageGrid } from '../common/Resource';
import { ClusterGroupErrorMessage } from './ClusterGroupErrorMessage';
import { useClusterCharts } from './useClusterCharts';

const STORAGE_KEY = 'headlamp.cluster-chart-views.v1';
interface SavedView {
  name: string;
  cluster: string;
}

const viewKey = ({ cluster, name }: SavedView) => JSON.stringify([cluster, name]);

function readViews(): SavedView[] {
  const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is SavedView =>
      typeof item?.name === 'string' &&
      !!item.name &&
      typeof item.cluster === 'string' &&
      !!item.cluster
  );
}

function SavedCharts({ cluster }: { cluster: string }) {
  const { defaultCharts, metricsError } = useClusterCharts(cluster);
  if (metricsError?.status === 403) return <ClusterGroupErrorMessage errors={[metricsError]} />;

  return (
    <Grid container spacing={4}>
      {defaultCharts.map(chart => (
        <Grid key={chart.id} item xs={12} sm={6} md={3}>
          <chart.component />
        </Grid>
      ))}
    </Grid>
  );
}

export default function ClusterChartViews() {
  const { t } = useTranslation();
  const clusters = useClustersConf();
  const currentClusters = useSelectedClusters();
  const currentCluster = currentClusters.length === 1 ? currentClusters[0] : undefined;
  const [views, setViews] = useState<SavedView[]>([]);
  const [selection, setSelection] = useState('');
  const [name, setName] = useState('');
  const [storageError, setStorageError] = useState(false);
  const selected = views.find(view => viewKey(view) === selection) ?? views[0];

  useEffect(() => {
    const refresh = () => {
      try {
        setViews(readViews());
        setStorageError(false);
      } catch {
        setStorageError(true);
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY || event.key === null) refresh();
    };
    refresh();
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  function updateViews(update: (previous: SavedView[]) => SavedView[]) {
    try {
      const next = update(readViews());
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      setViews(next);
      setStorageError(false);
      return true;
    } catch {
      setStorageError(true);
      return false;
    }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (!currentCluster || !name.trim() || !clusters || !Object.hasOwn(clusters, currentCluster)) {
      return;
    }
    const view = { name: name.trim(), cluster: currentCluster };
    const key = viewKey(view);
    if (updateViews(old => (old.some(item => viewKey(item) === key) ? old : [...old, view]))) {
      setSelection(key);
      setName('');
    }
  }

  return (
    <PageGrid>
      <Stack spacing={2}>
        <Typography component="h1" variant="h4">
          {t('Views')}
        </Typography>
        {storageError && <Alert severity="error">{t('Could not access saved views.')}</Alert>}
        {currentCluster ? (
          <Stack component="form" direction="row" spacing={2} onSubmit={save}>
            <TextField
              label={t('Name')}
              value={name}
              onChange={event => setName(event.target.value)}
            />
            <Button
              type="submit"
              disabled={!name.trim() || !clusters || !Object.hasOwn(clusters, currentCluster)}
            >
              {t('Save')}
            </Button>
          </Stack>
        ) : (
          <Alert severity="info">{t('Select one cluster to save a chart view.')}</Alert>
        )}
        {selected ? (
          <>
            <Stack direction="row" spacing={2}>
              <TextField
                select
                label={t('Views')}
                value={viewKey(selected)}
                onChange={event => setSelection(event.target.value)}
                sx={{ minWidth: 240 }}
              >
                {views.map(view => (
                  <MenuItem key={viewKey(view)} value={viewKey(view)}>
                    {view.name} · {view.cluster}
                  </MenuItem>
                ))}
              </TextField>
              <Button
                onClick={() =>
                  updateViews(old => old.filter(view => viewKey(view) !== viewKey(selected)))
                }
              >
                {t('Delete')}
              </Button>
            </Stack>
            <Typography component="h2" variant="h6">
              {selected.name} · {selected.cluster}
            </Typography>
            {clusters === null ? (
              <Loader title={t('Loading...')} />
            ) : Object.hasOwn(clusters, selected.cluster) ? (
              <SavedCharts key={selected.cluster} cluster={selected.cluster} />
            ) : (
              <Alert severity="warning">{t('No clusters found')}</Alert>
            )}
          </>
        ) : (
          <Typography>{t('No saved views.')}</Typography>
        )}
      </Stack>
    </PageGrid>
  );
}
