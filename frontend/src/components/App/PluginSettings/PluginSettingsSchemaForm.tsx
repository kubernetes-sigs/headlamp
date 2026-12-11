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
import {
  createPluginSettingsValidator,
  PluginSettingsSchema,
  PluginSettingsValidationError,
  PluginSettingsValidator,
} from '../../../settings/pluginSettingsValidation';
import { joinSettingsPath } from '../../../settings/settingsPath';
import {
  getDisplayMode,
  getNestedValue,
  resolveSettingValue,
} from '../../../settings/settingsResolution';

interface PluginSettingsSchemaFormProps {
  pluginName: string;
  schema: PluginSettingsSchema;
  data: Record<string, any>;
  adminSettings: AdminSettingsState;
  onDataChange: (data: Record<string, any>) => void;
  onValidityChange: (valid: boolean) => void;
}

export function schemaAllowsKey(schema: PluginSettingsSchema, key: string): boolean {
  if (typeof schema !== 'object' || schema === null) {
    return schema === true;
  }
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
  if (error.keyword === 'required' && error.instancePath === '') {
    return String(error.params.missingProperty);
  }
  return error.instancePath
    .replace(/^\//, '')
    .split('/')[0]
    .replace(/~1/g, '/')
    .replace(/~0/g, '~');
}

function resolveFieldSchema(
  schema: Record<string, any>,
  field: Record<string, any>
): Record<string, any> {
  if (!field || typeof field !== 'object') {
    return {};
  }
  const references = new Set<string>();
  let current: any = field;

  while (current && typeof current === 'object' && typeof current.$ref === 'string') {
    if (!current.$ref.startsWith('#/') || references.has(current.$ref)) {
      return {};
    }
    references.add(current.$ref);
    let target: any = schema;
    for (const part of current.$ref.slice(2).split('/')) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(part);
      } catch {
        decoded = part;
      }
      const key = decoded.replace(/~1/g, '/').replace(/~0/g, '~');
      if (!target || typeof target !== 'object' || !Object.hasOwn(target, key)) {
        return {};
      }
      target = target[key];
    }
    if (!target || typeof target !== 'object') {
      return {};
    }
    current = target;
  }

  return current;
}

function isNullableType(field: Record<string, any>): boolean {
  return Array.isArray(field.type) && field.type.includes('null');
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
  const rawProperty =
    field && schema.properties && Object.hasOwn(schema.properties, field)
      ? schema.properties[field]
      : undefined;
  const target = rawProperty ? resolveFieldSchema(schema, rawProperty) : schema;
  const message = target?.errorMessage ?? schema.errorMessage;
  if (typeof message === 'string') {
    return message;
  }
  return message?.[error.keyword];
}

export function createErrorsByField(
  errors: PluginSettingsValidationError[],
  schema: PluginSettingsSchema,
  translate: (message: string) => string
): Record<string, string> {
  const schemaObject = typeof schema === 'object' && schema !== null ? schema : {};
  const result: Record<string, string> = Object.create(null);
  for (const error of errors) {
    const field = errorField(error);
    const message = schemaErrorMessage(schemaObject, error) ?? error.message ?? 'Invalid value';
    result[field] = translate(message);
  }
  return result;
}

export function getFieldType(
  schema: Record<string, any>,
  field: Record<string, any>
): string | undefined {
  const resolved = resolveFieldSchema(schema, field);
  if (!resolved || typeof resolved !== 'object') {
    return undefined;
  }

  if (typeof resolved.type === 'string') {
    return resolved.type;
  }
  if (!Array.isArray(resolved.type)) {
    return undefined;
  }

  const primitiveTypes = new Set(['boolean', 'integer', 'number', 'string']);
  const nonNullTypes = resolved.type.filter(type => type !== 'null');
  if (
    resolved.type.length <= 2 &&
    nonNullTypes.length === 1 &&
    primitiveTypes.has(nonNullTypes[0]) &&
    (resolved.type.length === 1 || resolved.type.includes('null'))
  ) {
    return nonNullTypes[0];
  }
  return undefined;
}

export function createValidator(schema: PluginSettingsSchema) {
  return createPluginSettingsValidator(schema);
}

export default function PluginSettingsSchemaForm(props: PluginSettingsSchemaFormProps) {
  const { pluginName, schema, data, adminSettings, onDataChange, onValidityChange } = props;
  const { t } = useTranslation(pluginName);
  const { t: tApp } = useAppTranslation();
  const [clearedFields, setClearedFields] = useState<Set<string>>(() => new Set());
  const schemaObject = useMemo<Record<string, any>>(
    () => (typeof schema === 'object' && schema !== null ? schema : {}),
    [schema]
  );
  const schemaProperties = useMemo<Record<string, any>>(
    () =>
      schemaObject.properties && typeof schemaObject.properties === 'object'
        ? schemaObject.properties
        : {},
    [schemaObject]
  );
  const validator = useMemo(() => createValidator(schema), [schema]);
  const candidateData = useMemo(() => {
    const result: Record<string, any> = {};
    const allKeys = new Set([...Object.keys(data), ...Object.keys(schemaProperties)]);
    for (const name of allKeys) {
      if (schemaObject.additionalProperties === false && !schemaAllowsKey(schema, name)) {
        continue;
      }
      const path = joinSettingsPath('plugins', pluginName, name);
      const display = getDisplayMode(adminSettings, path);
      const adminControlled = display === 'hidden' || display === 'disabled';
      const adminDefault = getNestedValue(adminSettings.defaults, path);
      const value = adminControlled
        ? resolveSettingValue(path, undefined, undefined, adminSettings).value
        : Object.hasOwn(data, name) && !clearedFields.has(name)
        ? data[name]
        : adminDefault !== undefined
        ? adminDefault
        : undefined;
      if (value !== undefined) {
        Object.defineProperty(result, name, {
          configurable: true,
          enumerable: true,
          writable: true,
          value,
        });
      }
    }
    return result;
  }, [adminSettings, clearedFields, data, pluginName, schema, schemaObject, schemaProperties]);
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
    const next: Record<string, any> = {};
    for (const [key, existing] of Object.entries(data)) {
      if (key === name && value === undefined) {
        continue;
      }
      Object.defineProperty(next, key, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: existing,
      });
    }
    if (value === undefined) {
      setClearedFields(fields => new Set(fields).add(name));
    } else {
      Object.defineProperty(next, name, {
        configurable: true,
        enumerable: true,
        writable: true,
        value,
      });
      setClearedFields(fields => {
        const nextFields = new Set(fields);
        nextFields.delete(name);
        return nextFields;
      });
    }
    onDataChange(next);
  }

  function isFieldHidden(name: string): boolean {
    return (
      getDisplayMode(adminSettings, joinSettingsPath('plugins', pluginName, name)) === 'hidden'
    );
  }

  function isFieldDisabled(name: string): boolean {
    return (
      getDisplayMode(adminSettings, joinSettingsPath('plugins', pluginName, name)) === 'disabled'
    );
  }

  return (
    <Stack spacing={2} sx={{ p: 1 }}>
      {schemaObject.description && <Alert severity="info">{t(schemaObject.description)}</Alert>}
      {Object.entries<Record<string, any>>(schemaProperties).map(([name, rawField]) => {
        if (isFieldHidden(name)) {
          return null;
        }
        const field = resolveFieldSchema(schemaObject, rawField);
        const label = t(field.title ?? name);
        const error = errorsByField[name];
        const disabled = isFieldDisabled(name);
        const fieldType = getFieldType(schemaObject, rawField);
        const isNullable = isNullableType(field);
        const isRequired = Boolean(schemaObject.required?.includes(name));
        const fieldValue = Object.hasOwn(effectiveData, name) ? effectiveData[name] : undefined;
        const helperId = `${pluginName}-${name}-helper`;
        if (fieldType === 'boolean' && !isNullable) {
          return (
            <Stack key={name}>
              <FormControlLabel
                control={
                  <Checkbox
                    checked={Boolean(fieldValue)}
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

        if (fieldType === 'boolean' && isNullable) {
          const currentValue =
            !disabled && clearedFields.has(name)
              ? ''
              : fieldValue === true
              ? 'true'
              : fieldValue === false
              ? 'false'
              : fieldValue === null
              ? 'null'
              : '';
          return (
            <TextField
              key={name}
              label={label}
              value={currentValue}
              disabled={disabled}
              select
              required={isRequired}
              error={Boolean(error)}
              helperText={error ?? (field.description ? t(field.description) : undefined)}
              onChange={event => {
                const value = event.target.value;
                if (value === 'true') {
                  update(name, true);
                } else if (value === 'false') {
                  update(name, false);
                } else if (value === 'null') {
                  update(name, null);
                } else {
                  update(name, undefined);
                }
              }}
            >
              {!isRequired && <MenuItem value="">{tApp('translation|Default')}</MenuItem>}
              <MenuItem value="null">null</MenuItem>
              <MenuItem value="true">true</MenuItem>
              <MenuItem value="false">false</MenuItem>
            </TextField>
          );
        }

        const isNumber = fieldType === 'number' || fieldType === 'integer';
        const displayedValue = !disabled && clearedFields.has(name) ? '' : fieldValue ?? '';
        return (
          <TextField
            key={name}
            label={label}
            value={displayedValue}
            disabled={disabled}
            type={isNumber ? 'number' : 'text'}
            select={Array.isArray(field.enum)}
            required={isRequired}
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
                !isRequired &&
                value === '' &&
                !field.enum.includes('');
              const withoutField = Object.fromEntries(
                Object.entries(effectiveData).filter(([fieldName]) => fieldName !== name)
              );
              const validateFieldValue = (candidate: Record<string, any>) =>
                acceptsFieldValue(validator, candidate, name);
              const nullIsValid =
                isNullable && validateFieldValue({ ...effectiveData, [name]: null });
              const unsetValueIsValid = validateFieldValue(withoutField);

              if (isOptionalEnumDefault) {
                update(name, undefined);
                return;
              }
              if (isNumber) {
                if (value === '') {
                  update(
                    name,
                    nullIsValid && (isRequired || !unsetValueIsValid) ? null : undefined
                  );
                } else {
                  update(name, Number(value));
                }
                return;
              }
              if (fieldType === 'string' && value === '') {
                const emptyStringIsValid = validateFieldValue({ ...effectiveData, [name]: '' });
                if (!emptyStringIsValid) {
                  if (nullIsValid && (isRequired || !unsetValueIsValid)) {
                    update(name, null);
                    return;
                  }
                  if (!isRequired && unsetValueIsValid) {
                    update(name, undefined);
                    return;
                  }
                }
              }
              update(name, value);
            }}
          >
            {Array.isArray(field.enum) && !isRequired && !field.enum.includes('') && (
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
          ([name]) => name === '' || isFieldHidden(name) || !Object.hasOwn(schemaProperties, name)
        )
        .map(([name, message]) => (
          <Alert key={name || 'schema'} severity="error">
            {message}
          </Alert>
        ))}
    </Stack>
  );
}
