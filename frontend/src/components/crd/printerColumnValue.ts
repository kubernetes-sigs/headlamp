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
 * A `.field` whose name contains at least one escaped dot. The name ends at the next
 * unescaped dot, bracket, parenthesis, space, operator or quote.
 */
const FIELD_WITH_ESCAPED_DOT =
  /(\.\.?)((?:\\\.|[^.[\]()\s=!<>&|'",@\\])*\\\.(?:\\\.|[^.[\]()\s=!<>&|'",@\\])*)/g;

/**
 * Turns a printer column JSONPath into one jsonpath-plus understands.
 *
 * Kubernetes JSONPath lets a key contain dots when they are escaped, as in
 * `.metadata.labels.cluster\.x-k8s\.io/cluster-name`. jsonpath-plus has no such escape,
 * so those keys are rewritten in bracket notation: `.metadata.labels['cluster.x-k8s.io/cluster-name']`.
 * This applies to fields inside filters too, e.g. `[?(@.metadata.labels.a\.b/c=="x")]`.
 * Bracketed keys such as `['a\.b']` are unescaped. Other quoted strings, like the values
 * compared in a filter, are left alone, and so are paths without an escaped dot.
 */
export function toJSONPathPlus(jsonPath: string): string {
  if (!jsonPath.includes('\\.')) {
    return jsonPath;
  }

  // Split out quoted strings (odd indexes), so that only bracketed keys are unescaped
  return jsonPath
    .split(/('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")/)
    .map((part, index, parts) => {
      if (index % 2 === 1) {
        const isBracketedKey = parts[index - 1].endsWith('[') && parts[index + 1].startsWith(']');
        return isBracketedKey ? part.replace(/\\\./g, '.') : part;
      }
      return part.replace(
        FIELD_WITH_ESCAPED_DOT,
        (_match, dotPrefix: string, field: string) =>
          `${dotPrefix === '..' ? '..' : ''}['${field.replace(/\\\./g, '.')}']`
      );
    })
    .join('');
}

function getValueWithJSONPath(item: { jsonData: object }, jsonPath: string): string {
  let value: string | undefined;
  try {
    // Extract the value from the json item
    value = JSONPath({ path: '$' + toJSONPathPlus(jsonPath), json: item.jsonData });
  } catch (err) {
    console.error(`Failed to get value from JSONPath ${jsonPath} on CR item ${item}`);
  }

  // Make sure the value will be represented in string form (to account for
  // e.g. cases where we may get an array).
  return value?.toString() || '';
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
