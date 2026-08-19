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

import { KubeBackendTLSPolicy } from '../../lib/k8s/backendTLSPolicy';
import { KubeBackendTrafficPolicy } from '../../lib/k8s/backendTrafficPolicy';
import {
  KubeGateway,
  type KubeGatewayL4Route,
  type KubeGatewayTLSRoute,
} from '../../lib/k8s/gateway';
import { KubeGatewayClass } from '../../lib/k8s/gatewayClass';
import { KubeGRPCRoute } from '../../lib/k8s/grpcRoute';
import { KubeHTTPRoute } from '../../lib/k8s/httpRoute';
import { KubeReferenceGrant } from '../../lib/k8s/referenceGrant';

export const DEFAULT_GATEWAY: KubeGateway = {
  apiVersion: 'gateway.networking.k8s.io/v1',
  kind: 'Gateway',
  metadata: {
    creationTimestamp: '2023-07-19T09:48:42Z',
    generation: 1,
    name: 'default-gateway',
    namespace: 'default',
    resourceVersion: '12345',
    uid: 'abc123',
  },
  spec: {
    gatewayClassName: 'test',
    listeners: [
      {
        hostname: 'test',
        name: 'test',
        protocol: 'HTTP',
        port: 80,
      },
    ],
  },
  status: {
    addresses: [],
    listeners: [],
  },
};

// Regression fixture: the API can return a Gateway with no `spec`,
// which previously crashed the list view. `spec` is optional on KubeGateway, so this
// reproduces that case without a cast. apiVersion is v1 to match the endpoint that
// serves this fixture in the BrokenSpec story.
export const BROKEN_GATEWAY: KubeGateway = {
  apiVersion: 'gateway.networking.k8s.io/v1',
  kind: 'Gateway',
  metadata: {
    creationTimestamp: '2023-07-19T09:48:42Z',
    generation: 1,
    name: 'broken-gateway',
    namespace: 'default',
    resourceVersion: '12346',
    uid: 'abc999',
  },
  // no `spec` at all — the list view must handle this gracefully
  status: {},
};

export const DEFAULT_GATEWAY_CLASS: KubeGatewayClass = {
  apiVersion: 'gateway.networking.k8s.io/v1',
  kind: 'GatewayClass',
  metadata: {
    creationTimestamp: '2023-07-19T09:48:42Z',
    generation: 1,
    name: 'default-gateway-class',
    namespace: 'default',
    resourceVersion: '1234',
    uid: 'abc1234',
  },
  spec: {
    controllerName: 'test',
  },
  status: {},
};

export const DEFAULT_HTTP_ROUTE: KubeHTTPRoute = {
  apiVersion: 'gateway.networking.k8s.io/v1',
  kind: 'HTTPRoute',
  metadata: {
    creationTimestamp: '2023-07-19T09:48:42Z',
    generation: 1,
    name: 'default-httproute',
    namespace: 'default',
    resourceVersion: '1234',
    uid: 'abc1234',
  },
  spec: {
    hostnames: ['test'],
    parentRefs: [
      {
        group: 'gateway.networking.k8s.io',
        kind: 'Gateway',
        name: 'shared-gateway',
        namespace: 'envoy-gateway-system',
        sectionName: 'cloud-internal-https',
      },
    ],
    rules: [
      {
        name: 'test',
        backendRefs: [],
        matches: [
          {
            path: {
              type: 'PathPrefix',
              value: '/',
            },
            headers: [
              {
                type: 'Exact',
                name: 'x-env',
                value: 'canary',
              },
              {
                type: 'RegularExpression',
                name: 'x-user',
                value: '^admin-.*',
              },
            ],
            queryParams: [
              {
                type: 'Exact',
                name: 'debug',
                value: 'true',
              },
            ],
          },
        ],
        filters: [
          {
            requestRedirect: {
              port: 443,
              scheme: 'https',
              statusCode: 302,
            },
            type: 'RequestRedirect',
          },
        ],
      },
      {
        backendRefs: [
          {
            group: '',
            kind: 'Service',
            name: 'service',
            port: 8080,
            weight: 1,
          },
        ],
      },
    ],
  },
};

export const EMPTY_HTTP_ROUTE: KubeHTTPRoute = {
  apiVersion: 'gateway.networking.k8s.io/v1',
  kind: 'HTTPRoute',
  metadata: {
    creationTimestamp: '2023-07-19T09:48:42Z',
    generation: 1,
    name: 'default-httproute',
    namespace: 'default',
    resourceVersion: '1234',
    uid: 'abc1234',
  },
  spec: {
    hostnames: [],
    parentRefs: [],
    rules: [],
  },
};

export const DEFAULT_TCP_ROUTE: KubeGatewayL4Route = {
  apiVersion: 'gateway.networking.k8s.io/v1',
  kind: 'TCPRoute',
  metadata: {
    creationTimestamp: '2025-08-07T09:00:00Z',
    name: 'default-tcproute',
    namespace: 'default',
    resourceVersion: '12345',
    uid: 'tcp-route-uid',
  },
  spec: {
    parentRefs: [{ name: 'default-gateway', sectionName: 'tcp' }],
    rules: [
      {
        name: 'tcp-backend',
        backendRefs: [{ name: 'tcp-service', port: 9000, weight: 1 }],
      },
    ],
  },
  status: {
    parents: [
      {
        parentRef: { name: 'default-gateway', sectionName: 'tcp' },
        controllerName: 'gateway.example.com/controller',
        conditions: [
          {
            lastProbeTime: null,
            lastTransitionTime: '2025-08-07T09:01:00Z',
            reason: 'Accepted',
            status: 'True',
            type: 'Accepted',
          },
        ],
      },
    ],
  },
};

export const EMPTY_TCP_ROUTE: KubeGatewayL4Route = {
  apiVersion: 'gateway.networking.k8s.io/v1alpha2',
  kind: 'TCPRoute',
  metadata: {
    creationTimestamp: '2025-08-07T09:00:00Z',
    name: 'empty-tcproute',
    namespace: 'default',
    uid: 'empty-tcp-route-uid',
  },
  spec: {},
};

export const DEFAULT_TLS_ROUTE: KubeGatewayTLSRoute = {
  apiVersion: 'gateway.networking.k8s.io/v1',
  kind: 'TLSRoute',
  metadata: {
    creationTimestamp: '2026-08-12T08:00:34Z',
    name: 'default-tlsroute',
    namespace: 'default',
    resourceVersion: '149331',
    uid: 'tls-route-uid',
  },
  spec: {
    hostnames: ['secure.example.com'],
    parentRefs: [{ name: 'default-gateway', sectionName: 'tls' }],
    rules: [
      {
        name: 'tls-backend',
        backendRefs: [{ name: 'tls-service', port: 8443, weight: 1 }],
      },
    ],
  },
  status: {
    parents: [
      {
        parentRef: { name: 'default-gateway', sectionName: 'tls' },
        controllerName: 'gateway.example.com/controller',
        conditions: [
          {
            lastProbeTime: null,
            lastTransitionTime: '2026-08-12T08:01:00Z',
            reason: 'Accepted',
            status: 'True',
            type: 'Accepted',
          },
        ],
      },
    ],
  },
};

export const EMPTY_TLS_ROUTE: KubeGatewayTLSRoute = {
  apiVersion: 'gateway.networking.k8s.io/v1alpha2',
  kind: 'TLSRoute',
  metadata: {
    creationTimestamp: '2026-08-12T08:00:34Z',
    name: 'empty-tlsroute',
    namespace: 'default',
    uid: 'empty-tls-route-uid',
  },
  spec: {},
};

export const DEFAULT_UDP_ROUTE: KubeGatewayL4Route = {
  apiVersion: 'gateway.networking.k8s.io/v1',
  kind: 'UDPRoute',
  metadata: {
    creationTimestamp: '2025-08-07T10:00:00Z',
    name: 'default-udproute',
    namespace: 'default',
    resourceVersion: '54321',
    uid: 'udp-route-uid',
  },
  spec: {
    parentRefs: [{ name: 'default-gateway', sectionName: 'udp' }],
    rules: [
      {
        name: 'udp-backend',
        backendRefs: [{ name: 'udp-service', port: 5353 }],
      },
    ],
  },
  status: {
    parents: [
      {
        parentRef: { name: 'default-gateway', sectionName: 'udp' },
        controllerName: 'gateway.example.com/controller',
        conditions: [
          {
            lastProbeTime: null,
            lastTransitionTime: '2025-08-07T10:01:00Z',
            reason: 'Accepted',
            status: 'True',
            type: 'Accepted',
          },
        ],
      },
    ],
  },
};

export const EMPTY_UDP_ROUTE: KubeGatewayL4Route = {
  apiVersion: 'gateway.networking.k8s.io/v1alpha2',
  kind: 'UDPRoute',
  metadata: {
    creationTimestamp: '2025-08-07T10:00:00Z',
    name: 'empty-udproute',
    namespace: 'default',
    uid: 'empty-udp-route-uid',
  },
  spec: {},
};

export const DEFAULT_GRPC_ROUTE: KubeGRPCRoute = {
  apiVersion: 'gateway.networking.k8s.io/v1',
  kind: 'GRPCRoute',
  metadata: {
    creationTimestamp: '2023-07-19T09:48:42Z',
    generation: 1,
    name: 'default-grpcroute',
    namespace: 'default',
    resourceVersion: '1234',
    uid: 'abc1234',
  },
  spec: {
    hostnames: ['grpc.example.com', 'api.example.com'],
    parentRefs: [
      {
        group: 'gateway.networking.k8s.io',
        kind: 'Gateway',
        namespace: 'shared-gateway',
        name: 'envoy-gateway-system',
      },
      {
        group: 'gateway.networking.k8s.io',
        kind: 'Gateway',
        namespace: 'shared-gateway',
        sectionName: 'test',
        name: 'envoy-gateway-system-test',
      },
    ],
    rules: [
      {
        name: 'grpc-service-match',
        matches: [
          {
            method: {
              type: 'Exact',
              service: 'com.example.UserService',
              method: 'GetUser',
            },
            headers: [
              {
                type: 'Exact',
                name: 'x-environment',
                value: 'production',
              },
            ],
          },
        ],
        backendRefs: [
          {
            group: '',
            kind: 'Service',
            name: 'user-service',
            port: 9090,
            weight: 1,
          },
        ],
        filters: [
          {
            type: 'RequestHeaderModifier',
          },
        ],
      },
      {
        backendRefs: [
          {
            group: '',
            kind: 'Service',
            name: 'fallback-service',
            namespace: 'backend',
            port: 9090,
            weight: 1,
          },
        ],
      },
    ],
  },
};

export const DEFAULT_REFERENCE_GRANT: KubeReferenceGrant = {
  apiVersion: 'gateway.networking.k8s.io/v1',
  kind: 'ReferenceGrant',
  metadata: {
    uid: 'abc1234',
    name: 'example-refgrant',
    namespace: 'default',
    creationTimestamp: '2025-06-16T09:18:00Z',
  },
  spec: {
    from: [
      {
        group: 'gateway.networking.k8s.io',
        kind: 'HTTPRoute',
        namespace: 'default',
      },
    ],
    to: [
      {
        group: '',
        kind: 'Service',
        name: 'example-service',
      },
    ],
  },
};

export const DEFAULT_BACKEND_TLS_POLICY: KubeBackendTLSPolicy = {
  apiVersion: 'gateway.networking.k8s.io/v1',
  kind: 'BackendTLSPolicy',
  metadata: {
    uid: 'abc1234',
    name: 'example-policy',
    namespace: 'default',
    creationTimestamp: '2025-06-16T09:18:00Z',
  },
  spec: {
    targetRefs: [
      {
        group: '',
        kind: 'Service',
        name: 'example-service',
      },
    ],
    validation: {
      hostname: 'example.com',
      caCertificateRefs: [],
    },
  },
};

export const DEFAULT_BACKEND_TRAFFIC_POLICY: KubeBackendTrafficPolicy = {
  apiVersion: 'gateway.networking.x-k8s.io/v1alpha1',
  kind: 'XBackendTrafficPolicy',
  metadata: {
    uid: 'abc1234',
    name: 'example-traffic-policy',
    namespace: 'default',
    creationTimestamp: '2025-07-24T12:00:00Z',
  },
  spec: {
    targetRefs: [
      {
        group: 'gateway.networking.k8s.io',
        kind: 'Service',
        name: 'example-service',
      },
    ],
    retryConstraint: {
      budget: {
        percent: 10,
        interval: '30s',
      },
      minRetryRate: {
        count: 1,
        interval: '10s',
      },
    },
    sessionPersistence: {
      type: 'Cookie',
      cookieName: 'session-id',
    },
  },
};

export const COOKIE_BACKEND_TRAFFIC_POLICY: KubeBackendTrafficPolicy = {
  ...DEFAULT_BACKEND_TRAFFIC_POLICY,
  spec: {
    ...DEFAULT_BACKEND_TRAFFIC_POLICY.spec,
    sessionPersistence: {
      sessionName: 'session-id',
      type: 'Cookie',
      absoluteTimeout: '1h',
      cookieConfig: {
        lifetimeType: 'Permanent',
      },
    },
  },
};
