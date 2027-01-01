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

import { JSONPath } from 'jsonpath-plus';
import { localeDate } from '../../lib/util';

/**
 * Returns the text to show for a JSONPath result. Lists are joined with commas, and
 * objects are shown as JSON, since toString() would give "[object Object]".
 */
export function printerValueToString(value: unknown): string {
  if (Array.isArray(value)) {
    return value.map(printerValueToString).join(',');
  }
  if (value !== null && typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value ?? '');
}

function getValueWithJSONPath(item: { jsonData: object }, jsonPath: string): string {
  let value: unknown;
  try {
    // Extract the value from the json item
    value = JSONPath({ path: '$' + jsonPath, json: item.jsonData });
  } catch (err) {
    console.error(`Failed to get value from JSONPath ${jsonPath} on CR item ${item}`);
  }

  // Make sure the value will be represented in string form (to account for
  // e.g. cases where we may get an array).
  return printerValueToString(value);
}

/**
 * Returns the display value of an additionalPrinterColumn for a resource.
 * Date columns are formatted as a locale date, but only when the field is set;
 * a missing field is shown as empty instead of "Invalid Date".
 */
export function getPrinterColumnValue(
  item: { jsonData: object },
  colSpec: { jsonPath: string; type?: string }
): string {
  const value = getValueWithJSONPath(item, colSpec.jsonPath);
  if (colSpec.type === 'date' && value) {
    return localeDate(new Date(value));
  }
  return value;
}

/**
 * Returns the time of a date additionalPrinterColumn in milliseconds, for sorting, or 0
 * when the field is missing. The displayed value is a locale date string, which doesn't
 * sort by time.
 */
export function getPrinterColumnTime(
  item: { jsonData: object },
  colSpec: { jsonPath: string }
): number {
  return Date.parse(getValueWithJSONPath(item, colSpec.jsonPath)) || 0;
}
