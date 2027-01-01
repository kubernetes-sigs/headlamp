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

/** Read the reserved error code, which the cluster proxy strips from upstream responses. */
export function getClusterProxyErrorCode(response: Response, cluster?: string): ApiError['code'] {
  if (
    cluster &&
    response.status === 502 &&
    !response.redirected &&
    response.headers.get('X-Headlamp-Proxy-Error') === 'upstream_unreachable'
  ) {
    return 'upstream_unreachable';
  }
  return undefined;
}

/** Read the reserved exec-auth marker, which the cluster proxy strips from upstream responses. */
export function isClusterExecAuthError(response: Response): boolean {
  return (
    response.status === 401 &&
    !response.redirected &&
    response.headers?.get?.('X-Headlamp-Exec-Auth-Error') === 'true'
  );
}

/**
 * Error with additional information about the request that casued it
 * Used for backend response error handling
 */
export class ApiError extends Error {
  /** HTTP status code of the error */
  public status?: number;
  /** Present on a proxy-generated 502 for a direct API server DNS or dial failure. */
  public declare code?: 'upstream_unreachable';
  /** Namespace of the requested resource */
  public namespace?: string;
  /** Cluster name */
  public cluster?: string;
  /** Whether the backend reported an exec credential plugin authentication failure */
  public isExecAuthError?: boolean;

  constructor(
    public message: string,
    props?: { status?: number; namespace?: string; cluster?: string; isExecAuthError?: boolean }
  ) {
    super(message);
    this.status = props?.status;
    this.namespace = props?.namespace;
    this.cluster = props?.cluster;
    this.isExecAuthError = props?.isExecAuthError;
  }
}
