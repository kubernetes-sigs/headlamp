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
import _ from 'lodash';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { useDispatch } from 'react-redux';
import { useParams } from 'react-router-dom';
import ConfigMap from '../../lib/k8s/configMap';
import { clusterAction } from '../../redux/clusterActionSlice';
import { AppDispatch } from '../../redux/stores/store';
import EmptyContent from '../common/EmptyContent';
import { DataField, DetailsGrid } from '../common/Resource';
import { SectionBox } from '../common/SectionBox';
import { NameValueTable, NameValueTableRow } from '../common/SimpleTable';

/** Text the user typed for a key, and the value the key had when they started. */
interface Edit {
  value: string;
  base: string | undefined;
}

/**
 * Keeps the user's unsaved edits on top of the current values from the cluster, so changes
 * made elsewhere to other keys are shown and are not overwritten on save.
 */
function useEdits(current: Record<string, string> = {}) {
  const [edits, setEdits] = React.useState<Record<string, Edit>>({});

  const values = { ...current, ..._.mapValues(edits, edit => edit.value) };
  const hasConflict = Object.entries(edits).some(
    ([key, { value, base }]) => current[key] !== base && current[key] !== value
  );

  const edit = (key: string, value: string) =>
    setEdits(prev => ({
      ...prev,
      [key]: { value, base: _.has(prev, [key]) ? prev[key].base : current[key] },
    }));

  /** Drops the edits that were saved. Text typed since then stays, based on the saved value. */
  const markSaved = (saved: Record<string, string>) =>
    setEdits(prev =>
      Object.fromEntries(
        Object.entries(prev)
          .filter(([key, { value }]) => value !== saved[key])
          .map(([key, { value }]) => [key, { value, base: saved[key] }])
      )
    );

  return { values, hasConflict, edit, markSaved };
}

function ConfigMapDataSection({ item }: { item: ConfigMap }) {
  const { t } = useTranslation(['translation']);
  const dispatch: AppDispatch = useDispatch();

  const dataEdits = useEdits(item.data);
  const binaryDataEdits = useEdits(item.binaryData);
  const data = dataEdits.values;
  const binaryData = binaryDataEdits.values;

  const handleSave = () => {
    const updatedConfigMap = { ...item.jsonData, data, binaryData };
    dispatch(
      clusterAction(() => item.update(updatedConfigMap), {
        startMessage: t('translation|Applying changes to {{ itemName }}…', {
          itemName: item.metadata.name,
        }),
        cancelledMessage: t('translation|Cancelled changes to {{ itemName }}.', {
          itemName: item.metadata.name,
        }),
        successMessage: t('translation|Applied changes to {{ itemName }}.', {
          itemName: item.metadata.name,
        }),
        errorMessage: t('translation|Failed to apply changes to {{ itemName }}.', {
          itemName: item.metadata.name,
        }),
        onSuccess: () => {
          dataEdits.markSaved(data);
          binaryDataEdits.markSaved(binaryData);
        },
      })
    );
  };

  // DataField only reads its value when it mounts, so its key includes the value from the
  // cluster to show changes made elsewhere.
  const dataRows: NameValueTableRow[] = Object.entries(data).map(([key, value]) => ({
    name: key,
    value: (
      <DataField
        key={`${key}:${item.data?.[key]}`}
        label={key}
        disableLabel
        value={value}
        onChange={(newValue: string) => dataEdits.edit(key, newValue)}
      />
    ),
  }));

  const binaryDataRows: NameValueTableRow[] = Object.entries(binaryData).map(([key, value]) => ({
    name: key,
    value: (
      <DataField
        key={`${key}:${item.binaryData?.[key]}`}
        label={key}
        disableLabel
        value={value}
        onChange={(newValue: string) => binaryDataEdits.edit(key, newValue)}
      />
    ),
  }));

  return (
    <>
      <SectionBox title={t('translation|Data')}>
        {dataRows.length === 0 ? (
          <EmptyContent>{t('No data in this config map')}</EmptyContent>
        ) : (
          <NameValueTable rows={dataRows} />
        )}
      </SectionBox>
      <SectionBox title={t('translation|Binary Data')}>
        {binaryDataRows.length === 0 ? (
          <EmptyContent>{t('No binary data in this config map')}</EmptyContent>
        ) : (
          <NameValueTable rows={binaryDataRows} />
        )}
      </SectionBox>
      {(dataEdits.hasConflict || binaryDataEdits.hasConflict) && (
        <Alert severity="warning">
          {t(
            'translation|This resource was modified while you were editing. Your changes may conflict with the latest version.'
          )}
        </Alert>
      )}
      {binaryDataRows.length + dataRows.length > 0 && (
        <SectionBox display="flex" justifyContent="flex-end">
          <Button variant="contained" color="primary" onClick={handleSave}>
            {t('translation|Save')}
          </Button>
        </SectionBox>
      )}
    </>
  );
}

export default function ConfigDetails(props: {
  name?: string;
  namespace?: string;
  cluster?: string;
}) {
  const params = useParams<{ namespace: string; name: string }>();
  const { name = params.name, namespace = params.namespace, cluster } = props;

  return (
    <DetailsGrid
      resourceType={ConfigMap}
      name={name}
      namespace={namespace}
      cluster={cluster}
      withEvents
      extraSections={item =>
        item && [
          {
            id: 'headlamp.configmap-data',
            // An element, not a function: a new function on each render would remount the
            // section and drop unsaved edits.
            section: <ConfigMapDataSection key={item.metadata.uid} item={item} />,
          },
        ]
      }
    />
  );
}
