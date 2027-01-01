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

/*
 * This module was taken from the k8dash project.
 */

import _ from 'lodash';

const RAM_TYPES = ['Bi', 'Ki', 'Mi', 'Gi', 'Ti', 'Pi', 'Ei'];
const RAM_PRECISION = 1;
const UNITS = ['B', 'K', 'M', 'G', 'T', 'P', 'E'];

export const TO_GB = 1024 * 1024 * 1024;
export const TO_ONE_M_CPU = 1000000;
export const TO_ONE_CPU = 1000000000;

export function parseDiskSpace(value: string) {
  return parseUnitsOfBytes(value);
}

export function parseRam(value: string) {
  return parseUnitsOfBytes(value);
}

function parseUnitsOfBytes(value: string): number {
  if (!value) return 0;

  // Fractional byte suffixes are milli (m), micro (u), and nano (n).
  // Support integer and decimal quantities without matching other suffixes.
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)[mun]$/.test(value)) {
    const divisor = value.endsWith('n') ? 1e9 : value.endsWith('u') ? 1e6 : 1000;
    return parseFloat(value) / divisor;
  }

  // Kubernetes spells kilo with a lowercase k in the decimal suffixes
  // (m | "" | k | M | G | T | P | E), so 1k is 1000 while 1Ki is 1024. The
  // uppercase K is not a valid suffix, but it has been read as kilo here for a
  // long time, so it stays accepted.
  // The number also matches a decimal point with digits missing on either side,
  // which Kubernetes accepts. "1.Gi" reaches the UI verbatim and would otherwise
  // match only "1", dropping the suffix and reading it as one byte; ".5Gi" would
  // be read as "5Gi".
  // The exponent takes a sign, because the grammar is
  // <decimalExponent> ::= "e" <signedNumber> | "E" <signedNumber>. Without it
  // "1e+9" fell through to the suffix branch, where "e" is not a unit, and was
  // divided by 1000 instead of multiplied by a billion.
  const groups = value.match(/(\d+(?:\.\d*)?|\.\d+)([BkKMGTPEe])?(i)?([+-]?\d+)?/) || [];
  const number = parseFloat(groups[1]) * (value.startsWith('-') ? -1 : 1);

  // number ex. 1000
  if (groups[2] === undefined) {
    return number;
  }

  // number with exponent ex. 1e3
  if (groups[4] !== undefined) {
    return number * 10 ** parseInt(groups[4], 10);
  }

  // The binary suffixes are Ki, Mi, Gi and so on, all with an uppercase letter.
  // There is no lowercase ki, so it is left unparsed rather than read as 1024.
  if (groups[2] === 'k' && groups[3] !== undefined) {
    return number;
  }

  const unitIndex = _.indexOf(UNITS, groups[2] === 'k' ? 'K' : groups[2]);

  // Unit + i ex. 1Ki
  if (groups[3] !== undefined) {
    return number * 1024 ** unitIndex;
  }

  // Unit ex. 1K
  return number * 1000 ** unitIndex;
}

export function unparseRam(value: number) {
  let i = 0;
  while (_.round(value, RAM_PRECISION) >= 1024 && i < RAM_TYPES.length - 1) {
    i++;
    value /= 1024; // eslint-disable-line no-param-reassign
  }

  return {
    value: _.round(value, RAM_PRECISION),
    unit: RAM_TYPES[i],
  };
}

export function parseCpu(value: string) {
  if (!value) return 0;

  // parseFloat (not parseInt) so decimal-core quantities like "0.5" or "1.5"
  // keep their fractional part. Suffixed forms still parse ("500m" -> 500).
  const number = parseFloat(value);
  if (value.endsWith('n')) return number;
  if (value.endsWith('u')) return number * 1000;
  if (value.endsWith('m')) return number * 1000 * 1000;
  return number * 1000 * 1000 * 1000;
}

export function unparseCpu(value: string) {
  const result = parseFloat(value);

  return {
    value: _.round(result / 1000000, 2),
    unit: 'm',
  };
}

/**
 * Divides two Kubernetes resource quantities.
 * Useful for computing resource field references with divisors.
 * @param a - The dividend resource string (e.g., "1Gi", "500m")
 * @param b - The divisor resource string (e.g., "1Mi", "1")
 * @param resourceType - The type of resource ('cpu' or 'memory'). Defaults to 'memory'.
 * @returns The result of dividing a by b
 */
export function divideK8sResources(
  a: string,
  b: string,
  resourceType: 'cpu' | 'memory' = 'memory'
): number {
  const divisor = resourceType === 'cpu' ? parseCpu(b) : parseUnitsOfBytes(b);
  if (divisor <= 0 || !Number.isFinite(divisor)) {
    throw new Error(`Divisor must be greater than 0: ${b}`);
  }

  const dividend = resourceType === 'cpu' ? parseCpu(a) : parseUnitsOfBytes(a);
  return dividend / divisor;
}
