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
import Checkbox from '@mui/material/Checkbox';
import FormControlLabel from '@mui/material/FormControlLabel';
import FormHelperText from '@mui/material/FormHelperText';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation as useAppTranslation } from 'react-i18next';
import { useTranslation } from '../../../plugin/pluginI18n';
import { AdminSettingsState } from '../../../settings/adminSettingsSlice';
import { PluginSettingsAPI } from '../../../settings/pluginSettings';
import {
  createPluginSettingsValidator,
  PluginSettingsValidationError,
  PluginSettingsValidator,
} from '../../../settings/pluginSettingsValidation';
import { joinSettingsPath } from '../../../settings/settingsPath';
import { getNestedValue } from '../../../settings/settingsResolution';

interface PluginSettingsSchemaFormProps {
  pluginName: string;
  schema: Record<string, any>;
  data: Record<string, any>;
  adminSettings: AdminSettingsState;
  onDataChange: (data: Record<string, any>) => void;
  onValidityChange: (valid: boolean) => void;
}

export function schemaAllowsKey(schema: Record<string, any>, key: string): boolean {
  if (
    schema.properties &&
    typeof schema.properties === 'object' &&
    Object.hasOwn(schema.properties, key)
  ) {
    return true;
  }
  for (const pattern of Object.keys(schema.patternProperties ?? {})) {
    try {
      if (new RegExp(pattern).test(key)) {
        return true;
      }
    } catch {
      // Invalid patterns are reported by AJV as schema errors.
    }
  }
  return false;
}

function errorField(error: PluginSettingsValidationError): string {
  if (error.keyword === 'required') {
    return String(error.params.missingProperty);
  }
  return error.instancePath
    .replace(/^\//, '')
    .split('/')[0]
    .replace(/~1/g, '/')
    .replace(/~0/g, '~');
}

function acceptsFieldValue(
  validate: PluginSettingsValidator,
  value: Record<string, any>,
  fieldName: string
): boolean {
  const result = validate(value);
  if (result.valid || result.errors.some(error => errorField(error) === fieldName)) {
    return result.valid;
  }

  const rootErrors = result.errors.filter(error => error.instancePath === '');
  if (rootErrors.length === 0) {
    return true;
  }

  const withoutField = { ...value };
  delete withoutField[fieldName];
  const withoutFieldResult = validate(withoutField);
  if (withoutFieldResult.valid) {
    return false;
  }

  const remainingRootErrors = withoutFieldResult.errors.filter(error => error.instancePath === '');
  return !rootErrors.some(
    error =>
      !remainingRootErrors.some(
        remaining =>
          remaining.keyword === error.keyword &&
          remaining.schemaPath === error.schemaPath &&
          JSON.stringify(remaining.params) === JSON.stringify(error.params)
      )
  );
}

function schemaErrorMessage(
  schema: Record<string, any>,
  error: PluginSettingsValidationError
): string | undefined {
  const field = errorField(error);
  const target = field ? schema.properties?.[field] : schema;
  const message = target?.errorMessage ?? schema.errorMessage;
  if (typeof message === 'string') {
    return message;
  }
  return message?.[error.keyword];
}

export function createErrorsByField(
  errors: PluginSettingsValidationError[],
  schema: Record<string, any>,
  translate: (message: string) => string
): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  for (const error of errors) {
    const field = errorField(error);
    const message = schemaErrorMessage(schema, error) ?? error.message ?? 'Invalid value';
    result[field] = translate(message);
  }
  return result;
}

export function getFieldType(
  schema: Record<string, any>,
  field: Record<string, any>
): string | undefined {
  const references = new Set<string>();
  let current = field;

  while (typeof current.$ref === 'string') {
    if (!current.$ref.startsWith('#/') || references.has(current.$ref)) {
      return undefined;
    }
    references.add(current.$ref);
    current = current.$ref
      .slice(2)
      .split('/')
      .reduce(
        (value: any, part: string) => value?.[part.replace(/~1/g, '/').replace(/~0/g, '~')],
        schema
      );
    if (!current || typeof current !== 'object') {
      return undefined;
    }
  }

  if (typeof current.type === 'string') {
    return current.type;
  }
  if (!Array.isArray(current.type)) {
    return undefined;
  }

  const primitiveTypes = new Set(['boolean', 'integer', 'number', 'string']);
  const nonNullTypes = current.type.filter(type => type !== 'null');
  if (
    current.type.length <= 2 &&
    nonNullTypes.length === 1 &&
    primitiveTypes.has(nonNullTypes[0]) &&
    (current.type.length === 1 || current.type.includes('null'))
  ) {
    return nonNullTypes[0];
  }
  return undefined;
}

export function createValidator(schema: Record<string, any>) {
  return createPluginSettingsValidator(schema);
}

export default function PluginSettingsSchemaForm(props: PluginSettingsSchemaFormProps) {
  const { pluginName, schema, data, adminSettings, onDataChange, onValidityChange } = props;
  const { t } = useTranslation(pluginName);
  const { t: tApp } = useAppTranslation();
  const [clearedFields, setClearedFields] = useState<Set<string>>(() => new Set());
  const validator = useMemo(() => createValidator(schema), [schema]);
  const candidateData = useMemo(() => {
    const knownValues = Object.fromEntries(
      Object.entries(schema.properties ?? {}).flatMap(([name]) => {
        const path = joinSettingsPath('plugins', pluginName, name);
        const display = adminSettings.display[path];
        const adminControlled = display === 'hidden' || display === 'disabled';
        const adminDefault = getNestedValue(adminSettings.defaults, path);
        const value = adminControlled
          ? PluginSettingsAPI.get(pluginName, name)
          : Object.hasOwn(data, name) && !clearedFields.has(name)
          ? data[name]
          : adminDefault !== undefined
          ? adminDefault
          : undefined;
        return value === undefined ? [] : [[name, value]];
      })
    );
    if (schema.additionalProperties !== false) {
      return { ...data, ...knownValues };
    }
    const allowedExistingValues = Object.fromEntries(
      Object.entries(data).filter(([name]) => schemaAllowsKey(schema, name))
    );
    return { ...allowedExistingValues, ...knownValues };
  }, [adminSettings, clearedFields, data, pluginName, schema]);
  const validation = useMemo(() => {
    return validator(candidateData);
  }, [candidateData, validator]);
  const effectiveData =
    validation.settings &&
    typeof validation.settings === 'object' &&
    !Array.isArray(validation.settings)
      ? (validation.settings as Record<string, any>)
      : candidateData;

  useEffect(() => {
    onValidityChange(validation.valid);
  }, [onValidityChange, validation.valid]);

  const errorsByField = useMemo(
    () => createErrorsByField(validation.errors, schema, t),
    [schema, t, validation.errors]
  );

  if (validation.errors.some(error => error.keyword === 'schema')) {
    return (
      <Stack spacing={2} sx={{ p: 1 }}>
        <Alert severity="error">
          {validation.errors.find(error => error.keyword === 'schema')?.message ?? 'Invalid schema'}
        </Alert>
      </Stack>
    );
  }

  function update(name: string, value: any) {
    const next = value === undefined ? { ...data } : { ...data, [name]: value };
    if (value === undefined) {
      delete next[name];
      setClearedFields(fields => new Set(fields).add(name));
    } else {
      setClearedFields(fields => {
        const nextFields = new Set(fields);
        nextFields.delete(name);
        return nextFields;
      });
    }
    onDataChange(next);
  }

  return (
    <Stack spacing={2} sx={{ p: 1 }}>
      {schema.description && <Alert severity="info">{t(schema.description)}</Alert>}
      {Object.entries<Record<string, any>>(schema.properties ?? {}).map(([name, field]) => {
        if (PluginSettingsAPI.isHidden(pluginName, name)) {
          return null;
        }
        const label = t(field.title ?? name);
        const error = errorsByField[name];
        const disabled = PluginSettingsAPI.isDisabled(pluginName, name);
        const fieldType = getFieldType(schema, field);
        const helperId = `${pluginName}-${name}-helper`;
        if (fieldType === 'boolean') {
          return (
            <Stack key={name}>
              <FormControlLabel
                control={
                  <Checkbox
                    checked={effectiveData[name] ?? false}
                    disabled={disabled}
                    inputProps={{
                      'aria-describedby': error || field.description ? helperId : undefined,
                    }}
                    onChange={event => update(name, event.target.checked)}
                  />
                }
                label={label}
              />
              {(error || field.description) && (
                <FormHelperText id={helperId} error={Boolean(error)}>
                  {error ?? t(field.description)}
                </FormHelperText>
              )}
            </Stack>
          );
        }

        const isNumber = fieldType === 'number' || fieldType === 'integer';
        const displayedValue =
          !disabled && clearedFields.has(name) ? '' : effectiveData[name] ?? '';
        return (
          <TextField
            key={name}
            label={label}
            value={displayedValue}
            disabled={disabled}
            type={isNumber ? 'number' : 'text'}
            select={Array.isArray(field.enum)}
            required={schema.required?.includes(name)}
            error={Boolean(error)}
            helperText={error ?? (field.description ? t(field.description) : undefined)}
            inputProps={{
              min: field.minimum,
              max: field.maximum,
              step: fieldType === 'integer' ? 1 : undefined,
            }}
            onChange={event => {
              const value = event.target.value;
              const isOptionalEnumDefault =
                Array.isArray(field.enum) &&
                !schema.required?.includes(name) &&
                value === '' &&
                !field.enum.includes('');
              const isOptionalString =
                fieldType === 'string' && !schema.required?.includes(name) && value === '';
              const validateFieldValue = (candidate: Record<string, any>) =>
                acceptsFieldValue(validator, candidate, name);
              const emptyStringIsValid =
                isOptionalString && validateFieldValue({ ...effectiveData, [name]: '' });
              const unsetValueIsValid =
                isOptionalString &&
                validateFieldValue(
                  Object.fromEntries(
                    Object.entries(effectiveData).filter(([fieldName]) => fieldName !== name)
                  )
                );
              update(
                name,
                isOptionalEnumDefault
                  ? undefined
                  : isNumber
                  ? value === ''
                    ? undefined
                    : Number(value)
                  : isOptionalString && !emptyStringIsValid && unsetValueIsValid
                  ? undefined
                  : value
              );
            }}
          >
            {Array.isArray(field.enum) &&
              !schema.required?.includes(name) &&
              !field.enum.includes('') && (
                <MenuItem value="">{tApp('translation|Default')}</MenuItem>
              )}
            {field.enum?.map((option: string | number) => (
              <MenuItem key={String(option)} value={option}>
                {t(String(field.enumNames?.[field.enum.indexOf(option)] ?? option))}
              </MenuItem>
            ))}
          </TextField>
        );
      })}
      {Object.entries(errorsByField)
        .filter(
          ([name]) =>
            name === '' ||
            PluginSettingsAPI.isHidden(pluginName, name) ||
            !(name in (schema.properties ?? {}))
        )
        .map(([name, message]) => (
          <Alert key={name || 'schema'} severity="error">
            {message}
          </Alert>
        ))}
    </Stack>
  );
}
