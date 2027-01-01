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

import { parseAllDocuments, type ScalarTag, type Tags, type YAMLParseError } from 'yaml';

type YamlParseErrorWithMark = Error & {
  mark?: { line: number; column: number };
  reason?: string;
};

const yamlDigits = '[0-9_]*[0-9][0-9_]*';
const yamlFloatDigits = '[0-9](?:_?[0-9])*';
const yamlOctalDigits = '[0-7_]*[0-7][0-7_]*';
const yaml12OctalPattern = new RegExp(`^[-+]?0o${yamlOctalDigits}$`);
// go-yaml only resolves values starting with a digit, sign, or dot as floats.
// Dot-leading values go straight to strconv.ParseFloat, so underscores there
// must follow Go's digit-separator rules; elsewhere they are stripped first.
const yamlFloatPattern = new RegExp(
  `^(?:[-+](?:(?:${yamlDigits}\\.(?:[0-9_]*)?|\\.${yamlDigits})(?:[eE][-+]?${yamlDigits})?|${yamlDigits}[eE][-+]?${yamlDigits})|[0-9][0-9_]*(?:(?:\\.[0-9_]*)(?:[eE][-+]?${yamlDigits})?|[eE][-+]?${yamlDigits})|\\.${yamlFloatDigits}(?:[eE][-+]?${yamlFloatDigits})?)$`
);

// go-yaml accepts YAML 1.2's 0o octal notation in addition to legacy YAML 1.1 octals.
const yaml12OctalTag: ScalarTag = {
  identify: value =>
    typeof value === 'bigint' || (typeof value === 'number' && Number.isInteger(value)),
  default: true,
  tag: 'tag:yaml.org,2002:int',
  format: 'OCT',
  test: yaml12OctalPattern,
  resolve: value => {
    const cleaned = value.replace(/_/g, '');
    const sign = cleaned.startsWith('-') ? -1 : 1;

    return sign * Number.parseInt(cleaned.replace(/^[-+]?0o/, ''), 8);
  },
};

// go-yaml keeps `.nan` and `.inf` as floats but otherwise requires a digit in
// the mantissa. The yaml package's 1.1 float matchers accept `.` and `e10`.
const yamlSpecialFloatTag: ScalarTag = {
  identify: value => typeof value === 'number' && !Number.isFinite(value),
  default: true,
  tag: 'tag:yaml.org,2002:float',
  test: /^(?:[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/,
  resolve: value => {
    const lower = value.toLowerCase();

    if (lower === '.nan') {
      return Number.NaN;
    }

    return lower.startsWith('-') ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  },
};

const yamlFloatTag: ScalarTag = {
  identify: value => typeof value === 'number' && Number.isFinite(value),
  default: true,
  tag: 'tag:yaml.org,2002:float',
  test: yamlFloatPattern,
  resolve: value => Number.parseFloat(value.replace(/_/g, '')),
};

/**
 * go-yaml parses YAML 1.1 scalars, but does not resolve timestamps or base-60
 * numbers, and also accepts YAML 1.2-style `0o` octal values. Mirror that schema.
 */
function kubernetesYamlTags(tags: Tags): Tags {
  const withoutUnsupportedTags = tags.filter(tag => {
    if (typeof tag === 'string') {
      return tag !== 'timestamp' && tag !== 'intTime' && tag !== 'floatTime';
    }

    return (
      tag.tag !== 'tag:yaml.org,2002:timestamp' &&
      tag.format !== 'TIME' &&
      tag.tag !== 'tag:yaml.org,2002:float'
    );
  });

  return [...withoutUnsupportedTags, yaml12OctalTag, yamlSpecialFloatTag, yamlFloatTag];
}

const KUBERNETES_YAML_OPTIONS = {
  version: '1.1' as const,
  customTags: kubernetesYamlTags,
};

function toErrorWithMark(error: YAMLParseError): YamlParseErrorWithMark {
  const parseError = new Error(error.message) as YamlParseErrorWithMark;
  parseError.reason = error.message;
  const position = error.linePos?.[0];
  if (position) {
    // Monaco editor markers use zero-based line and column numbers.
    parseError.mark = { line: position.line - 1, column: position.col - 1 };
  }
  return parseError;
}

function parseAll(input: string): unknown[] {
  const documents = parseAllDocuments(input, KUBERNETES_YAML_OPTIONS);
  const error = documents.flatMap(document => document.errors)[0];
  if (error) {
    throw toErrorWithMark(error);
  }
  return documents.map(document => document.toJS());
}

/**
 * Parse all documents in a YAML stream with the YAML 1.1 rules kubectl uses.
 *
 * This parses octal numbers such as `0400` as 256 (not 400) and keeps dates as
 * strings. Empty documents are returned as null so callers can filter or report them.
 */
export function parseKubernetesYamlDocuments(input: string): unknown[] {
  return parseAll(input);
}

/**
 * Parse one YAML document with the YAML 1.1 rules kubectl uses.
 *
 * Throws when the input contains more than one document or is invalid YAML.
 */
export function parseKubernetesYamlDocument(input: string): unknown {
  const documents = parseAll(input);
  if (documents.length > 1) {
    throw new Error('Expected a single document in the stream, but found more');
  }
  return documents[0];
}
