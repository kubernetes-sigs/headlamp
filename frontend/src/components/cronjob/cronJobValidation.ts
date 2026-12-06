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

interface ScheduleField {
  min: number;
  max: number;
  /** Names that can be used instead of the numbers, starting at `min`. */
  names?: string[];
}

/** Minute, hour, day of the month, month and day of the week. */
const scheduleFields: ScheduleField[] = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  {
    min: 1,
    max: 12,
    names: ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'],
  },
  { min: 0, max: 6, names: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] },
];

const macro = /^@(?:yearly|annually|monthly|weekly|daily|midnight|hourly)$/;
const maxInt64 = (1n << 63n) - 1n;
const unitNanoseconds: Record<string, bigint> = {
  ns: 1n,
  us: 1000n,
  µs: 1000n,
  μs: 1000n,
  ms: 1000000n,
  s: 1000000000n,
  m: 60000000000n,
  h: 3600000000000n,
};

/** Go's time.ParseDuration scales a fractional component before truncating it to nanoseconds. */
function fractionalNanoseconds(digits: string, unit: bigint): bigint {
  let fraction = 0n;
  let scale = 1;
  for (const digit of digits) {
    if (fraction > maxInt64 / 10n) break;
    const next = fraction * 10n + BigInt(digit);
    if (next > maxInt64 + 1n) break;
    fraction = next;
    scale *= 10;
  }
  return BigInt(Math.trunc(Number(fraction) * (Number(unit) / scale)));
}

function isValidDuration(duration: string): boolean {
  const limit = duration.startsWith('-') ? maxInt64 + 1n : maxInt64;
  const value = duration.replace(/^[+-]/, '');
  if (value === '0') return true;

  // A sticky match must consume each component exactly where the last one ended.
  const component = /(?:(\d+)(?:\.(\d*))?|\.(\d+))(ns|us|µs|μs|ms|s|m|h)/y;
  let total = 0n;
  while (component.lastIndex < value.length) {
    const match = component.exec(value);
    if (!match) return false;
    const [, whole = '', fraction, fractionOnly, suffix] = match;
    const integer = whole.replace(/^0+/, '');
    if (integer.length > 19) return false;
    const unit = unitNanoseconds[suffix];
    total += BigInt(integer) * unit + fractionalNanoseconds(fraction ?? fractionOnly ?? '', unit);
    if (total > limit) return false;
  }
  return value.length > 0;
}

/** Checks one entry of a field, like `*`, `5`, `mon-fri` or `0-30/10`. */
function isValidEntry(entry: string, { min, max, names = [] }: ScheduleField): boolean {
  const match = entry.match(/^(?:[*?]|(\+?\d+|[a-z]+)(?:-(\+?\d+|[a-z]+))?)(?:\/(\+?\d+))?$/i);
  if (!match) {
    return false;
  }

  const [, from, to = from, step = '1'] = match;
  const stepDigits = step.replace(/^\+?0*/, '');
  if (!stepDigits || stepDigits.length > 19 || BigInt(stepDigits) > maxInt64) {
    return false;
  }
  if (from === undefined) {
    return true;
  }

  const toNumber = (value: string) => {
    const index = names.indexOf(value.toLowerCase());
    return index === -1 ? Number(value) : min + index;
  };
  return toNumber(from) >= min && toNumber(from) <= toNumber(to) && toNumber(to) <= max;
}

/**
 * Checks whether Kubernetes accepts a CronJob schedule. The rules are the ones of
 * cron.ParseStandard from github.com/robfig/cron, which the API server uses: five fields, or a
 * macro like `@daily`.
 */
export function isValidSchedule(schedule: unknown): boolean {
  if (typeof schedule !== 'string') {
    return false;
  }
  if (schedule.startsWith('@')) {
    return (
      macro.test(schedule) || (schedule.startsWith('@every ') && isValidDuration(schedule.slice(7)))
    );
  }

  const fields = schedule.trim().split(/\s+/);
  return (
    fields.length === scheduleFields.length &&
    fields.every((field, i) =>
      field
        .split(',')
        .filter(Boolean)
        .every(entry => isValidEntry(entry, scheduleFields[i]))
    )
  );
}
