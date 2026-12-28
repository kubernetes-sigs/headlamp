/*
 * Copyright 2026 The Kubernetes Authors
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

/** A GitHub `owner/name` pair, excluding the reserved names `.`, `..`, and `*.git`. */
const githubRepositoryPattern = /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$|.*\.git$)[A-Za-z0-9._-]+$/;

/** Product identity fields consumed by Electron Builder and the app runtime. */
export type ProductMetadata = {
  name?: string;
  companyName?: string;
  productName?: string;
  backendAppName?: string;
  version?: string;
  appId?: string;
  artifactName?: string;
  trayIcon?: string;
  /** GitHub `owner/name` repository used for update checks and release notes. */
  releaseRepository?: string;
  protocols?: Record<string, unknown>;
};

export function readMacOSAppId(manifest: unknown): string | undefined {
  const productAppId = readProductMetadata(manifest)?.appId;
  const platforms = (manifest as { platforms?: { mac?: { appId?: unknown } } }).platforms;
  const macAppId = platforms?.mac?.appId;
  return typeof macAppId === 'string' && macAppId !== '' ? macAppId : productAppId;
}

/**
 * Reads and validates product metadata without depending on build-time paths.
 *
 * @param manifest Parsed application build manifest.
 * @returns Validated product metadata, or undefined when it is not configured.
 * @throws When the manifest or product metadata is malformed.
 */
export function readProductMetadata(manifest: unknown): ProductMetadata | undefined {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Build manifest must be an object');
  }

  const product = (manifest as { product?: unknown }).product;
  if (product === undefined) {
    return undefined;
  }
  if (!product || typeof product !== 'object' || Array.isArray(product)) {
    throw new Error('Build manifest product must be an object');
  }

  const metadata = product as ProductMetadata;
  const scalarFields = [
    'name',
    'companyName',
    'productName',
    'backendAppName',
    'version',
    'appId',
    'artifactName',
    'trayIcon',
    'releaseRepository',
  ] as const;
  for (const field of scalarFields) {
    if (metadata[field] !== undefined && typeof metadata[field] !== 'string') {
      throw new Error(`Build manifest product.${field} must be a string`);
    }
  }
  if (
    metadata.backendAppName !== undefined &&
    (metadata.backendAppName.trim() === '' || /[^\x20-\x7e]/.test(metadata.backendAppName))
  ) {
    throw new Error('Build manifest product.backendAppName must be non-blank printable ASCII');
  }
  if (
    metadata.releaseRepository !== undefined &&
    !githubRepositoryPattern.test(metadata.releaseRepository)
  ) {
    throw new Error('Build manifest product.releaseRepository must be a GitHub owner/name pair');
  }
  if (
    metadata.protocols !== undefined &&
    (!metadata.protocols ||
      typeof metadata.protocols !== 'object' ||
      Array.isArray(metadata.protocols))
  ) {
    throw new Error('Build manifest product.protocols must be an object');
  }
  if (metadata.protocols !== undefined) {
    const schemes = metadata.protocols.schemes;
    if (
      !Array.isArray(schemes) ||
      schemes.length === 0 ||
      schemes.some(scheme => typeof scheme !== 'string' || scheme === '')
    ) {
      throw new Error(
        'Build manifest product.protocols.schemes must be a non-empty array of strings'
      );
    }
  }

  return metadata;
}
