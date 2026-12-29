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

import Autocomplete from '@mui/material/Autocomplete';
import TextField from '@mui/material/TextField';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { formatOffset, getTimezoneOffsetHours } from './formatOffset';

// Modern IANA names that ICU/Intl.supportedValuesOf omits or exposes under legacy links.
const EXTRA_TIMEZONE_NAMES = [
  'UTC',
  'Etc/UTC',
  'Asia/Kolkata',
  'Asia/Ho_Chi_Minh',
  'Asia/Kathmandu',
  'Asia/Yangon',
  'Europe/Kyiv',
];

export interface TimezoneSelectorProps {
  initialTimezone?: string;
  onChange: (timezone: string) => void;
  /** The custom ID to be used when this component is inside NameValueTable for ARIA labelledby */
  nameLabelID?: string;
  disabled?: boolean;
}

/** Returns undefined for zones that the browser's timezone data doesn't include. */
function getTimezoneOption(name: string, date = new Date()) {
  try {
    return { name, offset: getTimezoneOffsetHours(name, date) };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return undefined;
  }
}

export default function TimezoneSelect(props: TimezoneSelectorProps) {
  const { onChange, initialTimezone, nameLabelID, disabled } = props;
  const { i18n, t } = useTranslation();
  const baseOptions = React.useMemo(() => {
    const supported =
      typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
    const timezoneNames = Array.from(new Set([...EXTRA_TIMEZONE_NAMES, ...supported]));
    const now = new Date();
    return timezoneNames.flatMap(name => getTimezoneOption(name, now) ?? []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [i18n.language]);
  const timezoneOptions = React.useMemo(() => {
    if (!initialTimezone || baseOptions.some(option => option.name === initialTimezone)) {
      return baseOptions;
    }

    // Intl can format fixed-offset zones and aliases that it does not enumerate.
    const savedOption = getTimezoneOption(initialTimezone);
    if (!savedOption) {
      console.warn('Unsupported saved timezone:', initialTimezone);
      return baseOptions;
    }
    return [...baseOptions, savedOption];
  }, [baseOptions, initialTimezone]);

  return (
    <Autocomplete
      id="timezone-selector-autocomplete"
      disabled={disabled}
      options={timezoneOptions}
      getOptionLabel={option => `(UTC${formatOffset(option.offset)}) ${option.name}`}
      disableClearable
      autoComplete
      includeInputInList
      openOnFocus
      renderInput={params => (
        <TextField
          {...params}
          helperText={t('Timezone')}
          size="small"
          variant="outlined"
          inputProps={{
            ...params.inputProps,
            ...(nameLabelID ? { 'aria-labelledby': nameLabelID } : {}),
            'aria-label': nameLabelID ? undefined : t('Timezone'),
          }}
        />
      )}
      onChange={(_ev, value) => onChange(value.name)}
      value={timezoneOptions.find(option => option.name === initialTimezone)}
    />
  );
}
