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
import ConfigMap, { KubeConfigMap } from '../../lib/k8s/configMap';
import { clusterAction } from '../../redux/clusterActionSlice';
import { AppDispatch } from '../../redux/stores/store';
import EmptyContent from '../common/EmptyContent';
import { DataField, DetailsGrid } from '../common/Resource';
import { SectionBox } from '../common/SectionBox';
import { NameValueTable, NameValueTableRow } from '../common/SimpleTable';

type Values = Record<string, string>;

/** Text the user typed for each key, and the value the key had when they started. */
type Edits = Record<string, { value: string; base: string | undefined }>;

/** The user's unsaved work on one ConfigMap. */
interface Draft {
  data: Edits;
  binaryData: Edits;
  /** Whether a save is running. */
  saving: boolean;
  /** The ConfigMap returned by the last save. */
  saved?: KubeConfigMap;
}

const emptyDraft: Draft = { data: {}, binaryData: {}, saving: false };

/** Puts the edits on top of the current values, so changes made elsewhere to other keys are kept. */
const applyEdits = (current: Values = {}, edits: Edits): Values => ({
  ...current,
  ..._.mapValues(edits, edit => edit.value),
});

const hasConflict = (current: Values = {}, edits: Edits) =>
  Object.entries(edits).some(
    ([key, { value, base }]) => current[key] !== base && current[key] !== value
  );

const dropUndone = (edits: Edits): Edits => _.pickBy(edits, ({ value, base }) => value !== base);

/** Bases the edits that were just saved on their saved values. Edits of other keys keep their base. */
const rebase = (edits: Edits, saved: Edits): Edits =>
  _.mapValues(edits, (edit, key) =>
    _.has(saved, [key]) ? { ...edit, base: saved[key].value } : edit
  );

/** Ends a save. Undone edits are only dropped here, as the save may still change their base. */
const endSave = (draft: Draft): Draft => ({
  ...draft,
  saving: false,
  data: dropUndone(draft.data),
  binaryData: dropUndone(draft.binaryData),
});

/** Compares versions as text, because large ones lose their last digits as a Number. */
const isNewerVersion = (a = '', b = '') => (a.length === b.length ? a > b : a.length > b.length);

/** Returns the ConfigMap from the last save until the page receives that version or a newer one. */
function getLatest(item: ConfigMap, saved?: KubeConfigMap): KubeConfigMap {
  return saved && isNewerVersion(saved.metadata?.resourceVersion, item.metadata.resourceVersion)
    ? saved
    : item.jsonData;
}

interface ValueEditorProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
}

/** DataField only reads its value when it mounts, so this remounts it when it shows another value. */
function ValueEditor({ label, value, onChange }: ValueEditorProps) {
  const [shown, setShown] = React.useState({ value, version: 0 });
  if (shown.value !== value) {
    setShown({ value, version: shown.version + 1 });
  }

  return (
    <DataField
      key={shown.version}
      label={label}
      disableLabel
      value={value}
      onChange={(newValue: string) => {
        setShown(prev => ({ ...prev, value: newValue }));
        onChange(newValue);
      }}
    />
  );
}

interface ConfigMapDataSectionProps {
  item: ConfigMap;
  draft: Draft;
  updateDraft: (update: (draft: Draft) => Draft) => void;
}

function ConfigMapDataSection({ item, draft, updateDraft }: ConfigMapDataSectionProps) {
  const { t } = useTranslation(['translation']);
  const dispatch: AppDispatch = useDispatch();

  const latest = getLatest(item, draft.saved);
  const data = applyEdits(latest.data, draft.data);
  const binaryData = applyEdits(latest.binaryData, draft.binaryData);

  const edit = (field: 'data' | 'binaryData', key: string, value: string) =>
    updateDraft(prev => {
      const current = latest[field]?.[key];
      const oldBase = _.has(prev[field], [key]) ? prev[field][key].base : current;
      // Typing the current value accepts it, so it becomes the base.
      const base = value === current ? current : oldBase;
      const isUndone = !prev.saving && value === base;
      return {
        ...prev,
        [field]: isUndone
          ? _.pickBy(prev[field], (_edit, editedKey) => editedKey !== key)
          : { ...prev[field], [key]: { value, base } },
      };
    });

  const handleSave = () => {
    const updatedConfigMap = { ...latest, data, binaryData };
    let saved: KubeConfigMap | undefined;
    const handleFailure = () => updateDraft(endSave);

    updateDraft(prev => ({ ...prev, saving: true }));
    dispatch(
      clusterAction(
        async () => {
          saved = await item.update(updatedConfigMap);
        },
        {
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
          onSuccess: () =>
            updateDraft(prev =>
              endSave({
                ...prev,
                saved,
                data: rebase(prev.data, draft.data),
                binaryData: rebase(prev.binaryData, draft.binaryData),
              })
            ),
          onError: handleFailure,
          onCancelled: handleFailure,
        }
      )
    );
  };

  const dataRows: NameValueTableRow[] = Object.entries(data).map(([key, value]) => ({
    name: key,
    value: (
      <ValueEditor
        key={key}
        label={key}
        value={value}
        onChange={newValue => edit('data', key, newValue)}
      />
    ),
  }));

  const binaryDataRows: NameValueTableRow[] = Object.entries(binaryData).map(([key, value]) => ({
    name: key,
    value: (
      <ValueEditor
        key={key}
        label={key}
        value={value}
        onChange={newValue => edit('binaryData', key, newValue)}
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
      {(hasConflict(latest.data, draft.data) ||
        hasConflict(latest.binaryData, draft.binaryData)) && (
        <Alert severity="warning">
          {t(
            'translation|This resource was modified while you were editing. Your changes may conflict with the latest version.'
          )}
        </Alert>
      )}
      {binaryDataRows.length + dataRows.length > 0 && (
        <SectionBox display="flex" justifyContent="flex-end">
          <Button variant="contained" color="primary" disabled={draft.saving} onClick={handleSave}>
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

  // The route keeps this page mounted between ConfigMaps. The key drops the drafts of the last one.
  return (
    <ConfigDetailsContent
      key={JSON.stringify([cluster, namespace, name])}
      name={name}
      namespace={namespace}
      cluster={cluster}
    />
  );
}

interface ConfigDetailsContentProps {
  name: string;
  namespace: string;
  cluster?: string;
}

function ConfigDetailsContent({ name, namespace, cluster }: ConfigDetailsContentProps) {
  // Kept here by UID, because the section below remounts when another section appears above it.
  const [drafts, setDrafts] = React.useState<Record<string, Draft>>({});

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
            section: (
              <ConfigMapDataSection
                key={item.metadata.uid}
                item={item}
                draft={drafts[item.metadata.uid] ?? emptyDraft}
                updateDraft={update =>
                  setDrafts(prev => ({
                    ...prev,
                    [item.metadata.uid]: update(prev[item.metadata.uid] ?? emptyDraft),
                  }))
                }
              />
            ),
          },
        ]
      }
    />
  );
}
