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

import type { KubeObjectInterface } from './KubeObject';
import { KubeObject } from './KubeObject';
import type { KubeLoadBalancerIngress } from './service';

interface LegacyIngressRule {
  host: string;
  http: {
    paths: {
      path: string;
      backend: LegacyIngressBackend;
    }[];
  };
}

export interface IngressRule {
  host: string;
  http?: {
    paths: {
      path: string;
      pathType?: string;
      backend: IngressBackend;
    }[];
  };
}

interface LegacyIngressBackend {
  serviceName: string;
  // IntOrString in the Kubernetes API: a port number or a named port.
  servicePort: string | number;
}

/** Converts a legacy IntOrString servicePort, keeping named ports as names. */
function legacyServicePortToBackendPort(servicePort: string | number): {
  number?: number;
  name?: string;
} {
  if (typeof servicePort === 'number') {
    return { number: servicePort };
  }
  return /^\d+$/.test(servicePort) ? { number: parseInt(servicePort, 10) } : { name: servicePort };
}

export interface IngressBackend {
  service?: {
    name: string;
    port: {
      number?: number;
      name?: string;
    };
  };
  resource?: {
    apiVersion: string;
    kind: string;
    name: string;
  };
}

export interface KubeIngress extends KubeObjectInterface {
  spec: {
    ingressClassName?: string;
    rules?: IngressRule[] | LegacyIngressRule[];
    tls?: {
      hosts?: string[];
      secretName?: string;
    }[];
    defaultBackend?: {
      resource?: {
        apiVersion: string;
        kind: string;
        name: string;
      };
      service?: {
        name: string;
        port: {
          name?: string;
          number?: number;
        };
      };
    };
    [key: string]: any;
  };
  status?: {
    loadBalancer?: {
      ingress?: KubeLoadBalancerIngress[];
    };
  };
}

class Ingress extends KubeObject<KubeIngress> {
  static kind = 'Ingress';
  static apiName = 'ingresses';
  static apiVersion = ['networking.k8s.io/v1'];
  static isNamespaced = true;

  static getBaseObject(): KubeIngress {
    const baseObject = super.getBaseObject() as KubeIngress;
    baseObject.spec = {
      rules: [
        {
          host: '',
          http: {
            paths: [
              {
                path: '/',
                pathType: 'Prefix',
                backend: {
                  service: {
                    name: '',
                    port: {
                      number: 80,
                    },
                  },
                },
              },
            ],
          },
        },
      ],
      tls: [
        {
          hosts: [],
          secretName: '',
        },
      ],
    };
    return baseObject;
  }

  // Normalized, cached rules.
  private cachedRules: IngressRule[] = [];

  get spec(): KubeIngress['spec'] {
    return this.jsonData.spec;
  }

  getAddresses(): string {
    const ingressEntries = this.jsonData.status?.loadBalancer?.ingress ?? [];
    return ingressEntries
      .map(entry => entry.hostname || entry.ip)
      .filter(Boolean)
      .join(', ');
  }

  getHosts() {
    return this.spec.rules?.map(({ host }) => host).join(' | ');
  }

  getRules(): IngressRule[] {
    if (this.cachedRules.length > 0) {
      return this.cachedRules;
    }

    const rules: IngressRule[] = [];

    this.spec!.rules?.forEach(({ http, host }) => {
      if (http) {
        const paths = http.paths.map(pathEntry => {
          const { backend, path } = pathEntry;
          // pathType only exists on networking.k8s.io/v1 rules, so it stays undefined
          // for the legacy shape. Carry it through either way: consumers rely on
          // getRules() as the single normalized view of spec.rules.
          const pathType = (pathEntry as { pathType?: string }).pathType;

          if (!!(backend as LegacyIngressBackend).serviceName) {
            return {
              path,
              pathType,
              backend: {
                service: {
                  name: (backend as LegacyIngressBackend).serviceName,
                  port: legacyServicePortToBackendPort(
                    (backend as LegacyIngressBackend).servicePort
                  ),
                },
              },
            };
          } else {
            return {
              path,
              pathType,
              backend: backend as IngressBackend,
            };
          }
        });

        rules.push({
          host,
          http: { paths },
        });
      } else {
        rules.push({
          host,
          http: { paths: [] },
        });
      }
    });

    this.cachedRules = rules;
    return rules;
  }
}

export default Ingress;
