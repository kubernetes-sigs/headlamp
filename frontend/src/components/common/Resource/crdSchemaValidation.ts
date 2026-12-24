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
import { getClusterIdentityGeneration } from '../../../lib/queryClient';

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

// CRD lists are cached per cluster and identity generation so that edits do not trigger a
// request each time, while a login change or a CRD update is still picked up.
const CRD_CACHE_TTL_MS = 30_000;
const crdListCache = new Map<
  string,
  { generation: string; fetchedAt: number; list: Promise<any[]> }
>();

/** Forget the cached CRDs, for one cluster or for all of them. */
export function clearCRDSchemaCache(cluster?: string) {
  if (cluster === undefined) {
    crdListCache.clear();
  } else {
    crdListCache.delete(cluster);
  }
}

function loadCRDs(cluster: string): Promise<any[]> {
  const generation = getClusterIdentityGeneration(cluster);
  const cached = crdListCache.get(cluster);
  if (
    cached &&
    cached.generation === generation &&
    Date.now() - cached.fetchedAt < CRD_CACHE_TTL_MS
  ) {
    return cached.list;
  }

  const list = clusterRequest(CRD_LIST_PATH, { cluster: cluster || null }).then((res: any) => {
    // Drop responses that were requested under a previous identity.
    if (getClusterIdentityGeneration(cluster) !== generation) {
      throw new Error('Identity changed while loading CRDs');
    }
    return res?.items ?? [];
  });
  // Do not cache failures (RBAC, offline, ...) so that a later edit can retry.
  list.catch(() => {
    if (crdListCache.get(cluster)?.list === list) {
      crdListCache.delete(cluster);
    }
  });
  crdListCache.set(cluster, { generation, fetchedAt: Date.now(), list });
  return list;
}

// Keywords whose values are literal data, not sub-schemas.
const LITERAL_KEYWORDS = new Set(['enum', 'default', 'example', 'const']);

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
    } else if (key === 'exclusiveMinimum' || key === 'exclusiveMaximum') {
      // OpenAPI 3.0 uses booleans, JSON Schema uses numeric bounds.
      if (typeof value === 'boolean') {
        const bound = schema[key === 'exclusiveMinimum' ? 'minimum' : 'maximum'];
        if (value && typeof bound === 'number') {
          out[key] = bound;
          delete out[key === 'exclusiveMinimum' ? 'minimum' : 'maximum'];
        }
      } else {
        out[key] = value;
      }
    } else if (LITERAL_KEYWORDS.has(key)) {
      out[key] = value;
    } else if (typeof value === 'object') {
      out[key] = toJSONSchema(value as JSONSchema);
    } else {
      out[key] = value;
    }
  }
  // The minimum/maximum keys may be visited after the exclusive flag, so drop them here.
  if (schema.exclusiveMinimum === true && typeof schema.minimum === 'number') {
    delete out.minimum;
  }
  if (schema.exclusiveMaximum === true && typeof schema.maximum === 'number') {
    delete out.maximum;
  }

  if (schema['x-kubernetes-int-or-string']) {
    delete out.type;
    const typeUnion = [
      { type: 'integer' },
      { type: 'string' },
      ...(schema.nullable ? [{ type: 'null' }] : []),
    ];
    if (Array.isArray(out.anyOf) && out.anyOf.length > 0) {
      // Keep the alternatives the CRD already declares and require the type union in addition,
      // as the API server does when it unfolds this extension.
      out.anyOf = schema.nullable ? [...out.anyOf, { type: 'null' }] : out.anyOf;
      out.allOf = [...(Array.isArray(out.allOf) ? out.allOf : []), { anyOf: typeUnion }];
    } else {
      out.anyOf = typeUnion;
    }
  } else if (schema.nullable && out.type && typeof out.type === 'string') {
    out.type = [out.type, 'null'];
  }
  return out;
}

// Converted schemas are memoized by the original object so compiled validators are reused.
const convertedSchemaCache = new WeakMap<JSONSchema, JSONSchema>();

function convertSchemaCached(schema: JSONSchema): JSONSchema {
  let converted = convertedSchemaCache.get(schema);
  if (!converted) {
    converted = toJSONSchema(schema);
    convertedSchemaCache.set(schema, converted);
  }
  return converted;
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
  return schema ? convertSchemaCached(schema) : null;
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
  // js-yaml, which applies the editor text, resolves merge keys, so do the same here.
  const docs = parseAllDocuments(text, { lineCounter, merge: true });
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
    const docs = parseAllDocuments(text, { merge: true });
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
