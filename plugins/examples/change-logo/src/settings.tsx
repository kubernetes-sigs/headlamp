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

import { ConfigStore, Settings as PluginSettings } from '@kinvolk/headlamp-plugin/lib';
import { NameValueTable } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import Box from '@mui/material/Box';
import TextField from '@mui/material/TextField';
import { useEffect, useState } from 'react';

/**
 * The Settings component for the change-logo plugin allows users to configure certain properties, such as the logo URL.
 * The component uses the ConfigStore to manage the plugin configuration and automatically saves updates to the store.
 *
 */

/**
 * A text input component with auto-save functionality. It debounces the input value changes and triggers the onSave callback after a specified delay, allowing for efficient data saving with minimal performance impact.
 *
 * @param {Object} props - The component props.
 * @param {function(string): boolean | void} props.onSave - Callback function to save the value. Return false to keep the draft dirty.
 * @param {string} [props.defaultValue=''] - The default value of the input.
 * @param {number} [props.delay=1000] - The delay in milliseconds before the onSave callback is invoked after the user stops typing.
 * @param {string} [props.helperText=''] - Optional helper text to display below the input.
 * @param {string} [props.ariaLabel=''] - Optional accessibility label for the input.
 * @param {boolean} [props.disabled=false] - Whether the input is read-only.
 * @returns {JSX.Element} The AutoSaveInput component.
 */
export function AutoSaveInput({
  onSave,
  defaultValue = '',
  delay = 1000,
  helperText = '',
  ariaLabel = '',
  disabled = false,
  error = false,
}) {
  const [value, setValue] = useState(defaultValue);
  const [isDirty, setIsDirty] = useState(false);
  const [timer, setTimer] = useState(null);

  useEffect(() => {
    if (!isDirty) {
      setValue(defaultValue);
    }
  }, [defaultValue, isDirty]);

  useEffect(() => {
    if (disabled) {
      if (timer) {
        clearTimeout(timer);
        setTimer(null);
      }
      setIsDirty(false);
      setValue(defaultValue);
    }
  }, [defaultValue, disabled, timer]);

  const handleChange = event => {
    const newValue = event.target.value;
    setValue(newValue);
    setIsDirty(true);

    if (timer) {
      clearTimeout(timer);
    }

    const newTimer = setTimeout(() => {
      if (onSave(newValue) !== false) {
        setIsDirty(false);
      }
    }, delay);
    setTimer(newTimer);
  };

  useEffect(() => {
    // Cleanup on unmount
    return () => {
      if (timer) {
        clearTimeout(timer);
      }
    };
  }, [timer]);

  return (
    <TextField
      fullWidth
      disabled={disabled}
      InputProps={{ style: { borderBottom: '1px solid rgba(0, 0, 0, 0.42)' } }}
      InputLabelProps={{
        shrink: true,
        style: { display: 'none' },
      }}
      inputProps={ariaLabel ? { 'aria-label': ariaLabel } : {}}
      helperText={helperText}
      error={error}
      value={disabled ? defaultValue : value}
      onChange={handleChange}
      variant="standard"
    />
  );
}

export interface ChangeLogoSettings {
  url?: string;
}

export const store = new ConfigStore<ChangeLogoSettings>('change-logo');

/**
 * Settings component for managing plugin configuration details.
 * It allows users to update specific configuration properties, such as the logo URL,
 * and automatically saves these updates to a persistent store.
 *
 * @returns {JSX.Element} The rendered settings component with configuration options.
 */
export default function Settings() {
  const useConfig = store.useConfig();
  const currentConfig = useConfig();
  const effective = PluginSettings.useValidated<ChangeLogoSettings>('change-logo');
  const current = PluginSettings.useValidated<ChangeLogoSettings>('change-logo', {
    candidate: currentConfig ?? {},
  });
  const [validationError, setValidationError] = useState('');
  if (PluginSettings.isHidden('change-logo', 'url')) {
    return null;
  }
  const disabled = PluginSettings.isDisabled('change-logo', 'url');

  /**
   * Handles saving the updated configuration value to the store.
   * It updates the specified configuration property and refreshes the local component state
   * to reflect the latest configuration.
   *
   * @param {string} value - The new value for the configuration property to be updated.
   */
  /**
   * Persists a validated logo URL candidate.
   * @param {string} value - Editable URL, or an empty string to clear it.
   * @returns {void}
   */
  function handleSave(value) {
    const candidate: ChangeLogoSettings = value === '' ? {} : { url: value };
    const result = PluginSettings.validateForPlugin<ChangeLogoSettings>('change-logo', candidate);
    if (!result.valid) {
      setValidationError(result.errors[0]?.message ?? 'Invalid logo URL');
      return false;
    }
    setValidationError('');
    const updatedConfig = result.settings;
    // Save the updated configuration to the store
    store.set(updatedConfig);
    return true;
  }

  // Define rows for the settings table, including the AutoSaveInput component for the logo URL
  const settingsRows = [
    {
      name: 'Logo URL',
      value: (
        <AutoSaveInput
          defaultValue={
            disabled ? effective.value?.url : current.value?.url ?? effective.value?.url
          }
          disabled={disabled}
          onSave={handleSave}
          delay={1000}
          helperText={validationError || 'Enter the URL of your logo.'}
          error={Boolean(validationError)}
          ariaLabel="Logo URL"
        />
      ),
    },
  ];

  // Render the settings component
  return (
    <Box width={'80%'} style={{ paddingTop: '8vh' }}>
      <NameValueTable rows={settingsRows} />
    </Box>
  );
}
