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

import type { GatewayParentReference, GatewayRouteParentStatus } from './gateway';
import type { KubeObjectInterface } from './KubeObject';
import { KubeObject } from './KubeObject';

/**
 * HTTPRouteRule defines semantics for matching an HTTP request based on conditions (matches), processing it (filters), and forwarding the request to an API object (backendRefs).
 *
 * @see {@link https://gateway-api.sigs.k8s.io/reference/api-spec/main/spec/#httprouterule} Gateway API reference for HTTPRouteRule
 *
 * @see {@link https://gateway-api.sigs.k8s.io/reference/api-types/httproute/#rules} Gateway API definition for HTTPRouteRule
 */
export interface HTTPRouteRule {
  name?: string;
  backendRefs?: any[];
  matches?: any[];
  /**
   * Durations in Gateway API format, e.g. "10s" or "1m30s". "0s" turns the
   * timeout off.
   *
   * @see {@link https://gateway-api.sigs.k8s.io/reference/api-spec/main/spec/#httproutetimeouts} Gateway API reference for HTTPRouteTimeouts
   */
  timeouts?: {
    /** How long the gateway waits for the whole request to complete. */
    request?: string;
    /** How long the gateway waits for one request to a backend. */
    backendRequest?: string;
  };
  [key: string]: any;
}

/**
 * HTTPRoute is a Gateway API type for specifying routing behavior of HTTP requests from a Gateway listener to an API object, i.e. Service.
 *
 * @see {@link https://gateway-api.sigs.k8s.io/reference/api-spec/main/spec/#httproute} Gateway API reference for HTTPRoute
 *
 * @see {@link https://gateway-api.sigs.k8s.io/reference/api-types/httproute/} Gateway API definition for HTTPRoute
 */
export interface KubeHTTPRoute extends KubeObjectInterface {
  spec: {
    hostnames?: string[];
    parentRefs?: GatewayParentReference[];
    rules?: HTTPRouteRule[];
    [key: string]: any;
  };
  status?: { parents?: GatewayRouteParentStatus[] };
}

class HTTPRoute extends KubeObject<KubeHTTPRoute> {
  static kind = 'HTTPRoute';
  static apiName = 'httproutes';
  static apiVersion = ['gateway.networking.k8s.io/v1', 'gateway.networking.k8s.io/v1beta1'];
  static isNamespaced = true;

  get spec(): KubeHTTPRoute['spec'] {
    return this.jsonData.spec;
  }

  get hostnames(): string[] {
    return this.jsonData.spec.hostnames || [];
  }

  get rules(): HTTPRouteRule[] {
    return this.jsonData.spec.rules || [];
  }

  get parentRefs(): GatewayParentReference[] {
    return this.jsonData.spec.parentRefs || [];
  }

  get parents(): GatewayRouteParentStatus[] {
    return this.jsonData.status?.parents ?? [];
  }

  static get pluralName() {
    return 'httproutes';
  }
}

export default HTTPRoute;
