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

function reconcileConfigMapData(
  draft: Record<string, string>,
  prevSnapshot: Record<string, string>,
  incoming: Record<string, string>
): Record<string, string> {
  const next: Record<string, string> = {};
  const keys = new Set([...Object.keys(draft), ...Object.keys(incoming)]);

  for (const key of keys) {
    const hasDraft = Object.prototype.hasOwnProperty.call(draft, key);
    const hasPrev = Object.prototype.hasOwnProperty.call(prevSnapshot, key);
    const hasIncoming = Object.prototype.hasOwnProperty.call(incoming, key);

    if (hasDraft === hasPrev && (!hasDraft || draft[key] === prevSnapshot[key])) {
      if (hasIncoming) {
        next[key] = incoming[key];
      }
    } else if (hasDraft) {
      next[key] = draft[key];
    }
  }

  return next;
}

function ConfigMapDataSection({ item }: { item: ConfigMap }) {
  const { t } = useTranslation(['translation']);
  const dispatch: AppDispatch = useDispatch();

  const [data, setData] = React.useState(() => _.cloneDeep(item.data || {}));
  const [binaryData, setBinaryData] = React.useState(() => _.cloneDeep(item.binaryData || {}));
  const lastDataRef = React.useRef(_.cloneDeep(item.data || {}));
  const lastBinaryDataRef = React.useRef(_.cloneDeep(item.binaryData || {}));

  const handleDataFieldChange = (key: string, newValue: string) => {
    setData(prev => ({ ...prev, [key]: newValue }));
  };

  const handleBinaryDataFieldChange = (key: string, newValue: string) => {
    setBinaryData(prev => ({ ...prev, [key]: newValue }));
  };

  React.useEffect(() => {
    const newData = _.cloneDeep(item.data || {});
    const prevData = lastDataRef.current;
    if (!_.isEqual(newData, prevData)) {
      lastDataRef.current = newData;
      setData(prev => {
        const next = reconcileConfigMapData(prev, prevData, newData);
        return _.isEqual(next, prev) ? prev : next;
      });
    }

    const newBinaryData = _.cloneDeep(item.binaryData || {});
    const prevBinaryData = lastBinaryDataRef.current;
    if (!_.isEqual(newBinaryData, prevBinaryData)) {
      lastBinaryDataRef.current = newBinaryData;
      setBinaryData(prev => {
        const next = reconcileConfigMapData(prev, prevBinaryData, newBinaryData);
        return _.isEqual(next, prev) ? prev : next;
      });
    }
  }, [item.data, item.binaryData]);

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
      })
    );
  };

  const dataRows: NameValueTableRow[] = Object.entries(data).map(([key, value]) => ({
    name: key,
    value: (
      <DataField
        label={key}
        disableLabel
        value={value}
        onChange={(newValue: string) => handleDataFieldChange(key, newValue)}
      />
    ),
  }));

  const binaryDataRows: NameValueTableRow[] = Object.entries(binaryData).map(([key, value]) => ({
    name: key,
    value: (
      <DataField
        label={key}
        disableLabel
        value={value}
        onChange={(newValue: string) => handleBinaryDataFieldChange(key, newValue)}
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
            section: <ConfigMapDataSection key={item.metadata.uid} item={item} />,
          },
        ]
      }
    />
  );
}
