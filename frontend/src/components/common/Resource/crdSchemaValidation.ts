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

import Ajv from 'ajv';
import { isNode, LineCounter, parseAllDocuments } from 'yaml';
import { clusterRequest } from '../../../lib/k8s/api/v1/clusterRequests';

/** A validation problem located in the editor text (1-based lines and columns). */
export interface SchemaProblem {
  message: string;
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

type JSONSchema = Record<string, any>;

const CRD_LIST_PATH = '/apis/apiextensions.k8s.io/v1/customresourcedefinitions';

// CRD lists are cached per cluster so that edits do not trigger a request each time.
const crdListCache = new Map<string, Promise<any[]>>();

/** Forget the cached CRDs, for one cluster or for all of them. */
export function clearCRDSchemaCache(cluster?: string) {
  if (cluster === undefined) {
    crdListCache.clear();
  } else {
    crdListCache.delete(cluster);
  }
}

function loadCRDs(cluster: string): Promise<any[]> {
  let cached = crdListCache.get(cluster);
  if (!cached) {
    cached = clusterRequest(CRD_LIST_PATH, { cluster: cluster || null }).then(
      (list: any) => list?.items ?? []
    );
    // Do not cache failures (RBAC, offline, ...) so that a later edit can retry.
    cached.catch(() => crdListCache.delete(cluster));
    crdListCache.set(cluster, cached);
  }
  return cached;
}

/**
 * Convert the Kubernetes flavoured OpenAPI v3 schema of a CRD into plain JSON
 * Schema that Ajv understands.
 */
export function toJSONSchema(schema: JSONSchema): JSONSchema {
  if (Array.isArray(schema)) {
    return schema.map(toJSONSchema) as any;
  }
  if (!schema || typeof schema !== 'object') {
    return schema;
  }

  const out: JSONSchema = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties' && value && typeof value === 'object') {
      out[key] = Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, toJSONSchema(v as JSONSchema)])
      );
    } else if (key === 'nullable' || key.startsWith('x-kubernetes-')) {
      continue;
    } else if (typeof value === 'object') {
      out[key] = toJSONSchema(value as JSONSchema);
    } else {
      out[key] = value;
    }
  }

  if (schema['x-kubernetes-int-or-string']) {
    delete out.type;
    out.anyOf = [{ type: 'integer' }, { type: 'string' }];
  }
  if (schema.nullable && out.type && typeof out.type === 'string') {
    out.type = [out.type, 'null'];
  }
  return out;
}

/**
 * Look up the openAPIV3Schema of the CRD that defines the given apiVersion and kind.
 *
 * @returns the schema, or null if no CRD matches (for example for built-in resources).
 */
export async function getCRDSchema(
  apiVersion: string,
  kind: string,
  cluster: string
): Promise<JSONSchema | null> {
  const slash = apiVersion.lastIndexOf('/');
  if (slash < 0) {
    // Core group resources are not defined by CRDs.
    return null;
  }
  const group = apiVersion.slice(0, slash);
  const version = apiVersion.slice(slash + 1);

  const crds = await loadCRDs(cluster);
  const crd = crds.find(c => c?.spec?.group === group && c?.spec?.names?.kind === kind);
  const schema = crd?.spec?.versions?.find((v: any) => v.name === version)?.schema?.openAPIV3Schema;
  return schema ? toJSONSchema(schema) : null;
}

const validatorCache = new WeakMap<JSONSchema, ReturnType<Ajv['compile']>>();

function getValidator(schema: JSONSchema) {
  let validate = validatorCache.get(schema);
  if (!validate) {
    const ajv = new Ajv({ allErrors: true, strict: false, validateFormats: false });
    validate = ajv.compile(schema);
    validatorCache.set(schema, validate);
  }
  return validate;
}

function describeError(err: { keyword: string; message?: string; params: any }): string {
  switch (err.keyword) {
    case 'required':
      return `Missing required field "${err.params.missingProperty}"`;
    case 'type':
      return `Expected ${String(err.params.type)}`;
    case 'enum':
      return `Must be one of: ${(err.params.allowedValues as unknown[]).join(', ')}`;
    default:
      return err.message ? err.message.charAt(0).toUpperCase() + err.message.slice(1) : 'Invalid';
  }
}

/**
 * Validate every YAML document in the text that has the given apiVersion and kind
 * against the schema. Documents with other kinds, and text that does not parse,
 * produce no problems (parse errors are reported elsewhere).
 */
export function validateYAMLAgainstSchema(
  text: string,
  apiVersion: string,
  kind: string,
  schema: JSONSchema
): SchemaProblem[] {
  const lineCounter = new LineCounter();
  const docs = parseAllDocuments(text, { lineCounter });
  const validate = getValidator(schema);
  const problems: SchemaProblem[] = [];

  for (const doc of docs) {
    if (doc.errors.length > 0 || doc.get('apiVersion') !== apiVersion || doc.get('kind') !== kind) {
      continue;
    }
    validate(doc.toJS());

    for (const err of validate.errors ?? []) {
      let path: (string | number)[] = err.instancePath
        .split('/')
        .slice(1)
        .map(s => s.replace(/~1/g, '/').replace(/~0/g, '~'))
        .map(s => (/^\d+$/.test(s) ? Number(s) : s));
      const message = describeError(err);

      // Point at the closest node that exists in the document.
      let node: unknown = doc.getIn(path, true);
      while (!isNode(node) && path.length > 0) {
        path = path.slice(0, -1);
        node = path.length ? doc.getIn(path, true) : doc.contents;
      }
      if (!isNode(node) || !node.range) {
        continue;
      }
      const start = lineCounter.linePos(node.range[0]);
      const end = lineCounter.linePos(Math.max(node.range[1], node.range[0] + 1));
      problems.push({
        message,
        startLineNumber: start.line,
        startColumn: start.col,
        endLineNumber: end.line,
        endColumn: end.col,
      });
    }
  }
  return problems;
}

/**
 * Validate YAML text against the CRD schema for its apiVersion and kind, fetched
 * from the cluster. Failing to fetch the schema is not an error: it just yields no problems.
 */
export async function validateAgainstCRDSchema(
  text: string,
  cluster: string
): Promise<SchemaProblem[]> {
  try {
    const docs = parseAllDocuments(text);
    const seen = new Set<string>();
    const problems: SchemaProblem[] = [];
    for (const doc of docs) {
      const apiVersion = doc.get('apiVersion');
      const kind = doc.get('kind');
      if (typeof apiVersion !== 'string' || typeof kind !== 'string') continue;
      const key = `${apiVersion}|${kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const schema = await getCRDSchema(apiVersion, kind, cluster);
      if (schema) {
        problems.push(...validateYAMLAgainstSchema(text, apiVersion, kind, schema));
      }
    }
    return problems;
  } catch {
    return [];
  }
}
