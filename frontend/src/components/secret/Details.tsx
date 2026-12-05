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
import { Base64 } from 'js-base64';
import _ from 'lodash';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { useDispatch } from 'react-redux';
import { useParams } from 'react-router-dom';
import Secret, { KubeSecret } from '../../lib/k8s/secret';
import { clusterAction } from '../../redux/clusterActionSlice';
import { AppDispatch } from '../../redux/stores/store';
import EmptyContent from '../common/EmptyContent';
import { DetailsGrid, SecretField } from '../common/Resource';
import { SectionBox } from '../common/SectionBox';
import { NameValueTable, NameValueTableRow } from '../common/SimpleTable';

interface SecretDataSectionProps {
  /** The Secret resource passed by DetailsGrid when rendering a section component. */
  resource: Secret;
}

function SecretDataSection({ resource: item }: SecretDataSectionProps) {
  const { t } = useTranslation();
  const dispatch: AppDispatch = useDispatch();

  const [data, setData] = React.useState<Record<string, string>>(() =>
    _.cloneDeep(item.data || {})
  );
  const [isDirty, setIsDirty] = React.useState(false);
  const dataRef = React.useRef<Record<string, string>>(data);
  const lastDataRef = React.useRef<Record<string, string>>(_.cloneDeep(item.data || {}));
  const lastItemDataRef = React.useRef<Record<string, string>>(_.cloneDeep(item.data || {}));
  const lastResourceVersionRef = React.useRef<string | undefined>(item.metadata?.resourceVersion);
  const pendingSavedDataRef = React.useRef<Record<string, string> | null>(null);
  const inFlightSavesRef = React.useRef<Map<number, Record<string, string>>>(new Map());
  const supersededSavesRef = React.useRef<Map<number, Record<string, string>>>(new Map());
  const saveSeqRef = React.useRef(0);

  React.useEffect(() => {
    const newData = _.cloneDeep(item.data || {});
    const newRV = item.metadata?.resourceVersion;
    const prevRV = lastResourceVersionRef.current;

    // resourceVersion is an opaque string; only treat identical versions with
    // identical data as unchanged without assuming numeric or lexicographic order.
    if (newRV && prevRV && newRV === prevRV && _.isEqual(newData, lastItemDataRef.current)) {
      return;
    }

    if (newRV) {
      lastResourceVersionRef.current = newRV;
    }

    if (_.isEqual(newData, lastItemDataRef.current)) {
      return;
    }

    if (pendingSavedDataRef.current !== null && _.isEqual(newData, pendingSavedDataRef.current)) {
      pendingSavedDataRef.current = null;
      supersededSavesRef.current.clear();
      lastItemDataRef.current = _.cloneDeep(newData);
      if (!isDirty) {
        dataRef.current = newData;
        setData(newData);
        lastDataRef.current = newData;
      }
      return;
    }

    for (const [seq, prev] of inFlightSavesRef.current.entries()) {
      if (seq < saveSeqRef.current && _.isEqual(newData, prev)) {
        lastItemDataRef.current = _.cloneDeep(newData);
        return;
      }
    }

    for (const [seq, prev] of supersededSavesRef.current.entries()) {
      if (_.isEqual(newData, prev)) {
        supersededSavesRef.current.delete(seq);
        lastItemDataRef.current = _.cloneDeep(newData);
        return;
      }
    }

    if (!isDirty) {
      pendingSavedDataRef.current = null;
      supersededSavesRef.current.clear();
      dataRef.current = newData;
      setData(newData);
      lastDataRef.current = newData;
      lastItemDataRef.current = _.cloneDeep(newData);
    }
  }, [item, isDirty]);

  const computeIsDirty = (nextData: Record<string, string>) =>
    !_.isEqual(nextData, lastDataRef.current) || inFlightSavesRef.current.has(saveSeqRef.current);

  const handleFieldChange = (key: string, newValue: string) => {
    const nextData = { ...dataRef.current, [key]: Base64.encode(newValue) };
    dataRef.current = nextData;
    setData(nextData);
    setIsDirty(computeIsDirty(nextData));
  };

  const handleSave = () => {
    const seq = ++saveSeqRef.current;
    const savedData = _.cloneDeep(dataRef.current);
    inFlightSavesRef.current.set(seq, savedData);
    pendingSavedDataRef.current = savedData;
    const updatedSecret: KubeSecret = { ...item.jsonData, data: savedData };
    dispatch(
      clusterAction(() => item.update(updatedSecret), {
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
          inFlightSavesRef.current.delete(seq);
          if (seq !== saveSeqRef.current) {
            supersededSavesRef.current.set(seq, savedData);
            return;
          }
          lastDataRef.current = savedData;
          setIsDirty(!_.isEqual(dataRef.current, savedData));
        },
        onError: () => {
          inFlightSavesRef.current.delete(seq);
          supersededSavesRef.current.delete(seq);
          if (seq === saveSeqRef.current) {
            pendingSavedDataRef.current = null;
            setIsDirty(computeIsDirty(dataRef.current));
          }
        },
        onCancelled: () => {
          inFlightSavesRef.current.delete(seq);
          supersededSavesRef.current.delete(seq);
          if (seq === saveSeqRef.current) {
            pendingSavedDataRef.current = null;
            setIsDirty(computeIsDirty(dataRef.current));
          }
        },
      })
    );
  };

  const mainRows: NameValueTableRow[] = Object.entries(data).map(([key, val]) => ({
    name: key,
    nameID: key,
    value: (
      <SecretField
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
            section: SecretDataSection,
          },
        ]
      }
    />
  );
}
