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

export function resolveRootSchema(schema: PluginSettingsSchema): PluginSettingsSchema {
  if (typeof schema === 'boolean') {
    return schema;
  }
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return {};
  }
  return resolveSchemaReference(schema, schema);
}

export function schemaAllowsKey(schema: PluginSettingsSchema, key: string): boolean {
  const resolved = resolveRootSchema(schema);
  if (typeof resolved !== 'object' || resolved === null) {
    return resolved === true;
  }
  if (
    resolved.properties &&
    typeof resolved.properties === 'object' &&
    Object.hasOwn(resolved.properties, key)
  ) {
    return true;
  }
  for (const pattern of Object.keys(resolved.patternProperties ?? {})) {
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

function resolveSchemaReference(
  document: Record<string, any>,
  node: unknown
): PluginSettingsSchema {
  if (typeof node === 'boolean') {
    return node;
  }
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    return {};
  }
  const references = new Set<string>();
  let current: any = node;

  while (
    current &&
    typeof current === 'object' &&
    !Array.isArray(current) &&
    typeof current.$ref === 'string'
  ) {
    if (!current.$ref.startsWith('#/') || references.has(current.$ref)) {
      return {};
    }
    references.add(current.$ref);
    let decodedFragment: string;
    try {
      decodedFragment = decodeURIComponent(current.$ref.slice(1));
    } catch {
      return {};
    }
    if (!decodedFragment.startsWith('/')) {
      return {};
    }
    let target: any = document;
    for (const part of decodedFragment.slice(1).split('/')) {
      const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
      if (!target || typeof target !== 'object' || !Object.hasOwn(target, key)) {
        return {};
      }
      target = target[key];
    }
    if (typeof target === 'boolean') {
      return target;
    }
    if (!target || typeof target !== 'object' || Array.isArray(target)) {
      return {};
    }
    current = target;
  }

  return current;
}

function resolveFieldSchema(
  schema: Record<string, any>,
  field: Record<string, any>
): Record<string, any> {
  const resolved = resolveSchemaReference(schema, field);
  return typeof resolved === 'object' && resolved !== null ? resolved : {};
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
  document: Record<string, any>,
  rootSchema: Record<string, any>,
  error: PluginSettingsValidationError
): string | undefined {
  const field = errorField(error);
  const rawProperty =
    field && rootSchema.properties && Object.hasOwn(rootSchema.properties, field)
      ? rootSchema.properties[field]
      : undefined;
  const target = rawProperty ? resolveFieldSchema(document, rawProperty) : rootSchema;
  const message = target?.errorMessage ?? rootSchema.errorMessage;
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
  const schemaDocument = typeof schema === 'object' && schema !== null ? schema : {};
  const resolvedRoot = resolveRootSchema(schema);
  const rootSchemaObject =
    typeof resolvedRoot === 'object' && resolvedRoot !== null ? resolvedRoot : {};
  const result: Record<string, string> = Object.create(null);
  for (const error of errors) {
    const field = errorField(error);
    const message =
      schemaErrorMessage(schemaDocument, rootSchemaObject, error) ??
      error.message ??
      'Invalid value';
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
  const safeData = useMemo<Record<string, any>>(
    () => (data && typeof data === 'object' && !Array.isArray(data) ? data : {}),
    [data]
  );
  const schemaDocument = useMemo<Record<string, any>>(
    () => (typeof schema === 'object' && schema !== null ? schema : {}),
    [schema]
  );
  const rootSchema = useMemo<Record<string, any>>(() => {
    const resolved = resolveRootSchema(schema);
    return typeof resolved === 'object' && resolved !== null ? resolved : {};
  }, [schema]);
  const schemaProperties = useMemo<Record<string, any>>(
    () =>
      rootSchema.properties && typeof rootSchema.properties === 'object'
        ? rootSchema.properties
        : {},
    [rootSchema]
  );
  const validator = useMemo(() => createValidator(schema), [schema]);
  const candidateData = useMemo(() => {
    const result: Record<string, any> = {};
    const allKeys = new Set([...Object.keys(safeData), ...Object.keys(schemaProperties)]);
    for (const name of allKeys) {
      if (rootSchema.additionalProperties === false && !schemaAllowsKey(schema, name)) {
        continue;
      }
      const path = joinSettingsPath('plugins', pluginName, name);
      const display = getDisplayMode(adminSettings, path);
      const adminControlled = display === 'hidden' || display === 'disabled';
      const adminDefault = getNestedValue(adminSettings.defaults, path);
      const value = adminControlled
        ? resolveSettingValue(path, undefined, undefined, adminSettings).value
        : Object.hasOwn(safeData, name) && !clearedFields.has(name)
        ? safeData[name]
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
  }, [adminSettings, clearedFields, pluginName, rootSchema, safeData, schema, schemaProperties]);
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
    for (const [key, existing] of Object.entries(safeData)) {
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
      {rootSchema.description && <Alert severity="info">{t(rootSchema.description)}</Alert>}
      {Object.entries<Record<string, any>>(schemaProperties).map(([name, rawField]) => {
        if (isFieldHidden(name)) {
          return null;
        }
        const field = resolveFieldSchema(schemaDocument, rawField);
        const label = t(field.title ?? name);
        const error = errorsByField[name];
        const disabled = isFieldDisabled(name);
        const fieldType = getFieldType(schemaDocument, rawField);
        const isNullable = isNullableType(field);
        const isRequired = Boolean(rootSchema.required?.includes(name));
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
