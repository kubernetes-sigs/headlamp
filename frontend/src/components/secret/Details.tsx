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
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import { Base64 } from 'js-base64';
import _ from 'lodash';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { useDispatch } from 'react-redux';
import { useParams } from 'react-router-dom';
import Secret from '../../lib/k8s/secret';
import { clusterAction } from '../../redux/clusterActionSlice';
import { AppDispatch } from '../../redux/stores/store';
import EmptyContent from '../common/EmptyContent';
import { DetailsGrid, SecretField } from '../common/Resource';
import { SectionBox } from '../common/SectionBox';
import { NameValueTable, NameValueTableRow } from '../common/SimpleTable';

interface SecretDataSectionProps {
  /** The Secret resource whose data fields are displayed and edited. */
  item: Secret;
}

/** An unsaved value of one key, in base64. */
interface SecretEdit {
  value: string;
  /** What the Secret held for the key when the user began editing it. */
  base?: string;
}

type SecretEdits = Record<string, SecretEdit>;

/** The value saved last, and the version of the Secret it was saved over. */
interface SavedValues {
  resourceVersion?: string;
  values: Record<string, string>;
}

/** Secret keys such as "constructor" must not resolve to inherited properties. */
function ownValue<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  return record && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

/** @returns Whether one of the pending saves will replace value, held by key. */
function willBeReplaced(pending: Set<SecretEdits>, key: string, value: string): boolean {
  return Array.from(pending).some(sent => {
    const edit = ownValue(sent, key);
    return !!edit && edit.value !== value;
  });
}

/**
 * @param edits - The edits made so far.
 * @param sent - The edits whose values have been saved.
 * @param pending - The saves that have still to finish.
 * @returns The edits that remain.
 */
function unsavedEdits(
  edits: SecretEdits,
  sent: SecretEdits,
  pending: Set<SecretEdits>
): SecretEdits {
  return Object.fromEntries(
    Object.entries(edits).flatMap(([key, edit]) => {
      const saved = ownValue(sent, key);
      if (!saved) {
        return [[key, edit]];
      }
      if (edit.value === saved.value && !willBeReplaced(pending, key, edit.value)) {
        return [];
      }
      // A value typed after Save was clicked now builds on the saved one.
      return [[key, { value: edit.value, base: saved.value }]];
    })
  );
}

function SecretDataSection({ item }: SecretDataSectionProps) {
  const { t } = useTranslation();
  const dispatch: AppDispatch = useDispatch();

  // Only the values the user changed. Every other key shows what the Secret holds now, so saving
  // does not undo changes made elsewhere while the user was editing.
  const [edits, setEdits] = React.useState<SecretEdits>({});
  const [saved, setSaved] = React.useState<SavedValues>();
  // The edits sent by saves that have not finished or been cancelled.
  const pendingSaves = React.useRef(new Set<SecretEdits>());
  // A save can finish before the Secret is updated here. Its values are current until then.
  const current: Record<string, string> =
    saved && saved.resourceVersion === item.metadata.resourceVersion
      ? { ...item.data, ...saved.values }
      : { ...item.data };
  // For saves that are cancelled or fail, which can happen after the Secret has changed.
  const latest = React.useRef(current);
  latest.current = current;
  const data: Record<string, string> = { ...current, ..._.mapValues(edits, edit => edit.value) };
  // Edited keys that were also changed elsewhere, which saving would overwrite.
  const overwrittenKeys = Object.entries(edits)
    .filter(([key, { value, base }]) => ![value, base].includes(ownValue(current, key)))
    .map(([key]) => key);

  const handleFieldChange = (key: string, newValue: string) => {
    const encoded = Base64.encode(newValue);
    // Going back to the present value is still a change if a pending save will replace it.
    const isReplaced = willBeReplaced(pendingSaves.current, key, encoded);
    setEdits(prev => {
      if (ownValue(current, key) === encoded && !isReplaced) {
        return _.omit(prev, key);
      }
      const previous = ownValue(prev, key);
      const base = previous ? previous.base : ownValue(current, key);
      return { ...prev, [key]: { value: encoded, base } };
    });
  };

  const handleSave = () => {
    const updatedSecret = { ...item.jsonData, data };
    const resourceVersion = item.metadata.resourceVersion;
    // A copy, so that each save is tracked on its own.
    const sent = { ...edits };
    pendingSaves.current.add(sent);
    // For a cancelled or failed save. Drops the edits of its keys that now change nothing.
    const abandon = () => {
      pendingSaves.current.delete(sent);
      if (pendingSaves.current.size === 0) {
        setEdits(prev =>
          _.omitBy(
            prev,
            (edit, key) => !!ownValue(sent, key) && edit.value === ownValue(latest.current, key)
          )
        );
      }
    };
    // The edits are kept until the update succeeds, so a cancelled or failed save loses nothing.
    const save = async () => {
      let response;
      try {
        response = await item.update(updatedSecret);
      } catch (error) {
        abandon();
        throw error;
      }
      pendingSaves.current.delete(sent);
      setSaved({ resourceVersion, values: _.mapValues(sent, edit => edit.value) });
      const stillPending = new Set(pendingSaves.current);
      setEdits(prev => unsavedEdits(prev, sent, stillPending));
      return response;
    };
    dispatch(
      clusterAction(save, {
        onCancelled: abandon,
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
      })
    );
  };

  const mainRows: NameValueTableRow[] = Object.entries(data).map(([key, val]) => ({
    name: key,
    nameID: key,
    value: (
      <SecretField
        // Rows are positional. Keying by name stops a revealed state moving to another key.
        key={key}
        value={val}
        nameID={key}
        onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
          handleFieldChange(key, e.target.value)
        }
      />
    ),
  }));

  return (
    <SectionBox title={t('translation|Data')}>
      {mainRows.length === 0 ? (
        <EmptyContent>{t('No data in this secret')}</EmptyContent>
      ) : (
        <>
          <NameValueTable rows={mainRows} />
          {overwrittenKeys.length > 0 && (
            <Alert severity="warning" sx={{ mt: 2 }}>
              {t(
                'translation|Changed elsewhere while you were editing: {{ keys }}. Saving will overwrite the new values.',
                { keys: overwrittenKeys.join(', ') }
              )}
            </Alert>
          )}
          <Box mt={2} display="flex" justifyContent="flex-end">
            <Button variant="contained" color="primary" onClick={handleSave}>
              {t('translation|Save')}
            </Button>
          </Box>
        </>
      )}
    </SectionBox>
  );
}

export default function SecretDetails(props: {
  name?: string;
  namespace?: string;
  cluster?: string;
}) {
  const params = useParams<{ namespace: string; name: string }>();
  const { name = params.name, namespace = params.namespace, cluster } = props;
  const { t } = useTranslation();

  return (
    <DetailsGrid
      resourceType={Secret}
      name={name}
      namespace={namespace}
      cluster={cluster}
      withEvents
      extraInfo={item =>
        item && [
          {
            name: t('translation|Type'),
            value: item.type,
          },
        ]
      }
      extraSections={item =>
        item && [
          {
            id: 'headlamp.secrets-data',
            // An element keeps its state when the page re-renders, unlike an inline component.
            // The key drops unsaved edits when the page moves to another Secret. Clusters restored
            // from one backup can share a UID.
            section: <SecretDataSection key={`${item.cluster}/${item.metadata.uid}`} item={item} />,
          },
        ]
      }
    />
  );
}
