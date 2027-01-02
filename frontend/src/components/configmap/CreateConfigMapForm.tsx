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

import { Icon } from '@iconify/react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import Typography from '@mui/material/Typography';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { RecursivePartial } from '../../lib/k8s/api/v1/factories';
import type { KubeConfigMap } from '../../lib/k8s/configMap';
import CreateResourceForm, {
  FormSection,
  FormTextField,
  metadataSection,
} from '../common/Resource/CreateResourceForm';

/** A config map can stay incomplete while the user is filling out the form. */
export type ConfigMapDraft = RecursivePartial<KubeConfigMap>;

/** Props for the controlled config map creation form. */
export interface CreateConfigMapFormProps {
  resource?: ConfigMapDraft;
  onChange: (resource: ConfigMapDraft) => void;
  onValidChange?: (valid: boolean) => void;
}

const EMPTY_CONFIG_MAP_DRAFT: ConfigMapDraft = {};

const MAX_KEY_LENGTH = 253;
const VALID_KEY = /^[-._a-zA-Z0-9]+$/;

/** One editable `data` entry. `id` keeps React keys stable while the key is edited. */
interface DataRow {
  id: string;
  key: string;
  value: string;
}

type DataRowError = 'required' | 'invalid' | 'duplicate';

let dataRowIdCounter = 0;
const nextDataRowId = () => `configmap-data-${++dataRowIdCounter}`;

/** ConfigMap values are strings, so numbers, booleans and other YAML values are
 *  turned into text, as they will be when submitted. */
function valueToString(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (value !== null && typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value ?? '');
}

function buildRows(data: Record<string, unknown> | undefined): DataRow[] {
  return Object.entries(data ?? {}).map(([key, value]) => ({
    id: nextDataRowId(),
    key,
    value: valueToString(value),
  }));
}

/** Rows to the `data` map. Rows with a blank key are skipped, and on duplicate keys
 *  the first row wins. The form is reported invalid in both cases, so this
 *  only decides what the YAML preview shows. */
function rowsToData(rows: DataRow[]): Record<string, string> {
  // No prototype, so a key like "__proto__" becomes a normal entry instead of hitting the setter.
  const data: Record<string, string> = Object.create(null);
  for (const row of rows) {
    if (row.key && !Object.prototype.hasOwnProperty.call(data, row.key)) {
      data[row.key] = row.value;
    }
  }
  return data;
}

function dataEqual(a: Record<string, unknown>, b: Record<string, string>): boolean {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) {
    return false;
  }
  // Strict, so a non-string value (like `retries: 3`) counts as a change and gets
  // normalized to text instead of being submitted as a number.
  return aKeys.every(key => a[key] === b[key]);
}

/** Kubernetes only accepts keys made of letters, digits, '-', '_' and '.', at most
 *  253 characters, and not "." or ".." or anything starting with "..". */
function isValidKey(key: string): boolean {
  return (
    key.length <= MAX_KEY_LENGTH && VALID_KEY.test(key) && key !== '.' && !key.startsWith('..')
  );
}

/** Work out which rows have a problem the user needs to fix. */
function getDataRowErrors(rows: DataRow[]): Record<string, DataRowError> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(row.key, (counts.get(row.key) ?? 0) + 1);
  }

  const errors: Record<string, DataRowError> = {};
  for (const row of rows) {
    if (row.key === '') {
      errors[row.id] = 'required';
    } else if (!isValidKey(row.key)) {
      errors[row.id] = 'invalid';
    } else if ((counts.get(row.key) ?? 0) > 1) {
      errors[row.id] = 'duplicate';
    }
  }
  return errors;
}

interface ConfigMapDataFieldProps {
  value: unknown;
  onChange: (data: Record<string, string> | undefined) => void;
  onValidChange: (valid: boolean) => void;
}

function ConfigMapDataField({ value, onChange, onValidChange }: ConfigMapDataFieldProps) {
  const { t } = useTranslation(['translation']);
  const incoming = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;

  const [rows, setRows] = useState<DataRow[]>(() => buildRows(incoming));
  // The last map we sent to the parent, so an echo of our own change is not mistaken for
  // an outside edit (e.g. in the YAML editor) that should replace the rows.
  const lastEmittedRef = useRef<Record<string, string>>(rowsToData(rows));

  useEffect(() => {
    if (!dataEqual(incoming, lastEmittedRef.current)) {
      const next = buildRows(incoming);
      setRows(next);
      const data = rowsToData(next);
      lastEmittedRef.current = data;
      // Hand back the text version of values that were not strings, so that what is
      // submitted is what the rows show.
      if (Object.values(incoming).some(v => typeof v !== 'string')) {
        onChange(Object.keys(data).length > 0 ? data : undefined);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const errors = getDataRowErrors(rows);
  const valid = Object.keys(errors).length === 0;

  useEffect(() => {
    onValidChange(valid);
  }, [valid, onValidChange]);

  function commit(next: DataRow[]) {
    setRows(next);
    const data = rowsToData(next);
    lastEmittedRef.current = data;
    onChange(Object.keys(data).length > 0 ? data : undefined);
  }

  function addEntry() {
    commit([...rows, { id: nextDataRowId(), key: '', value: '' }]);
  }

  function errorText(error: DataRowError | undefined): string | undefined {
    switch (error) {
      case 'required':
        return t('translation|Key is required');
      case 'duplicate':
        return t('translation|Duplicate key');
      case 'invalid':
        return t(
          'translation|Keys may only contain letters, numbers, "-", "_" and ".", up to 253 characters'
        );
      default:
        return undefined;
    }
  }

  return (
    <Box>
      {rows.map(row => {
        const error = errors[row.id];
        return (
          <Box key={row.id} sx={{ display: 'flex', gap: 1, alignItems: 'flex-start', mb: 2 }}>
            <Box sx={{ width: '35%', flexShrink: 0 }}>
              <FormTextField
                label={t('translation|Key')}
                value={row.key}
                error={!!error}
                helperText={errorText(error)}
                onChange={e =>
                  commit(rows.map(r => (r.id === row.id ? { ...r, key: e.target.value } : r)))
                }
                inputProps={{ 'aria-label': t('translation|Data key') }}
              />
            </Box>
            <FormTextField
              label={t('translation|Value')}
              value={row.value}
              multiline
              minRows={1}
              maxRows={10}
              onChange={e =>
                commit(rows.map(r => (r.id === row.id ? { ...r, value: e.target.value } : r)))
              }
              inputProps={{ 'aria-label': t('translation|Data value') }}
            />
            <IconButton
              onClick={() => commit(rows.filter(r => r.id !== row.id))}
              color="default"
              size="small"
              sx={{ mt: 0.5 }}
              aria-label={t('translation|Remove data entry {{ name }}', { name: row.key })}
            >
              <Icon icon="mdi:close-circle" width={24} height={24} />
            </IconButton>
          </Box>
        );
      })}
      <Button
        onClick={addEntry}
        color="primary"
        size="small"
        aria-label={t('translation|Add data entry')}
      >
        <Icon icon="mdi:plus-circle" width={24} height={24} />
        <Typography variant="body2" sx={{ ml: 0.5 }}>
          {t('translation|New Entry')}
        </Typography>
      </Button>
    </Box>
  );
}

export default function CreateConfigMapForm(props: CreateConfigMapFormProps) {
  const { resource = EMPTY_CONFIG_MAP_DRAFT, onChange, onValidChange } = props;
  const { t } = useTranslation(['translation', 'glossary']);

  // The generic form can't see duplicate or invalid keys, because the data map only
  // holds the first row for each key, so the data field reports its own validity.
  const [formValid, setFormValid] = useState(false);
  const [dataValid, setDataValid] = useState(true);

  useEffect(() => {
    onValidChange?.(formValid && dataValid);
  }, [formValid, dataValid, onValidChange]);

  const sections: FormSection[] = [
    metadataSection(t),
    {
      title: t('translation|Data'),
      fields: [
        {
          key: 'data',
          path: 'data',
          label: t('translation|Entries'),
          helperText: t('translation|Text entries. Values can span multiple lines.'),
          render: ({ value, onChange: onDataChange }) => (
            <ConfigMapDataField
              value={value}
              onChange={onDataChange}
              onValidChange={setDataValid}
            />
          ),
        },
      ],
    },
  ];

  return (
    <CreateResourceForm
      sections={sections}
      resource={resource as Record<string, any>}
      onChange={onChange as (resource: Record<string, any>) => void}
      onValidChange={setFormValid}
    />
  );
}
