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

import { parseAllDocuments, type Tags, type YAMLParseError } from 'yaml';

type YamlParseErrorWithMark = Error & {
  mark?: { line: number; column: number };
  reason?: string;
};

/**
 * kubectl parses YAML 1.1 values through go-yaml, but keeps timestamps as strings.
 * The yaml package's 1.1 schema treats them as Date objects, so drop its timestamp tag.
 */
function withoutTimestampTag(tags: Tags): Tags {
  return tags.filter(tag =>
    typeof tag === 'string' ? tag !== 'timestamp' : tag.tag !== 'tag:yaml.org,2002:timestamp'
  );
}

const KUBERNETES_YAML_OPTIONS = {
  version: '1.1' as const,
  customTags: withoutTimestampTag,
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
