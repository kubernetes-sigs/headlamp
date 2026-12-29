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

import type { ConnectionPresentation } from '../../helpers/clusterPresentation';
import { getCombinedAllowedNamespaces } from '../../helpers/clusterSettings';
import { getCluster } from '../cluster';
import { KubeMetadata } from './KubeMetadata';
export {
  KubeObject,
  type KubeObjectClass,
  type KubeObjectInterface,
  type ApiListOptions,
  type ApiListSingleNamespaceOptions,
  type AuthRequestResourceAttrs,
} from './KubeObject';
export { type KubeMetadata } from './KubeMetadata';
export { type Workload } from './Workload';

export const HEADLAMP_ALLOWED_NAMESPACES = 'headlamp.allowed-namespaces';

/**
 * Gives an optionally configured list of allowed namespaces.
 *
 * @param cluster Optional cluster to check for allowed namespaces.
 *                If not given the current cluster allowed name spaces are used.
 *
 * @returns A list of configured name spaces for the given cluster or current cluster.
 *          If a zero length list, then no allowed namespace has been configured for cluster.
 *          If length > 0, allowed namespaces have been configured for this cluster.
 *          If not in a cluster it returns [].
 *
 * There are cases where a user doesn't have the authority to list
 * all the namespaces. In that case it becomes difficult to access things
 * around Headlamp. To prevent this we can allow the user to pass a set
 * of namespaces they know they have access to and we can use this set to
 * make requests to the API server.
 */
export function getAllowedNamespaces(cluster: string | null = getCluster()): string[] {
  if (!cluster) {
    return [];
  }

  return getCombinedAllowedNamespaces(cluster);
}

/** The Kubernetes resource and source entry used to discover a Headlamp cluster. */
export interface ClusterDiscoveryOrigin {
  /** Headlamp name of the management cluster, or an empty string if its connection cannot be resolved. */
  cluster: string;
  resource: {
    apiVersion: string;
    /** The Kubernetes API resource name, for example `clusterprofiles`. */
    plural: string;
    namespace: string;
    name: string;
    uid: string;
  };
  /** Identifies the entry within the source resource, such as a ClusterProfile access provider. */
  entryKey: string;
}

export interface Cluster {
  /** Connection key used for routes, authentication and persisted settings. */
  name: string;
  /** Metadata the backend sends with the connection, such as its source and origin. */
  meta_data?: {
    /** Human-readable name and fields to show for the connection. */
    presentation?: ConnectionPresentation;
    /** The resource a discovered connection was created from, and the connection to its cluster. */
    discoveryOrigin?: ClusterDiscoveryOrigin;
    [key: string]: any;
  };
  useToken?: boolean;
  /**
   * Either 'oidc' or ''. '' means unknown.
   */
  auth_type: string;
  /**
   * Whether requests to this cluster are authenticated with the backend's own service
   * account token, in which case a user-supplied token is never applied.
   */
  uses_service_account_token?: boolean;
  [propName: string]: any;
}

export interface StringDict {
  [key: string]: string;
}

export interface KubeOwnerReference {
  /** API version of the referent. */
  apiVersion: string;
  /**
   * If true, AND if the owner has the "foregroundDeletion" finalizer, then the owner cannot
   * be deleted from the key-value store until this reference is removed.
   *
   * @see {@link https://kubernetes.io/docs/concepts/architecture/garbage-collection/#foreground-deletion | foreground deletion}
   * for how the garbage collector interacts with this field and enforces the foreground deletion.
   *
   * Defaults to false. To set this field, a user needs "delete" permission of the owner,
   * otherwise 422 (Unprocessable Entity) will be returned.
   *
   */
  blockOwnerDeletion: boolean;
  /** If true, this reference points to the managing controller. */
  controller: boolean;
  /** Kind of the referent. */
  kind: string;
  /** Name of the referent. */
  name: string;
  /** UID of the referent. */
  uid: string;
}

/**
 * ManagedFieldsEntry is a workflow-id, a FieldSet and the group version of the
 * resource that the fieldset applies to.
 */
export interface KubeManagedFieldsEntry {
  /**
   * APIVersion defines the version of this resource that this field set applies to.
   * The format is "group/version" just like the top-level APIVersion field.
   * It is necessary to track the version of a field set because it cannot be
   * automatically converted.
   */
  apiVersion: string;
  /**
   * FieldsType is the discriminator for the different fields format and version.
   * There is currently only one possible value: "FieldsV1"
   */
  fieldsType: string;
  /**
   * FieldsV1 holds the first JSON version format as described in the "FieldsV1" type.
   */
  fieldsV1: object;
  /**
   * Manager is an identifier of the workflow managing these fields.
   */
  manager: string;
  /**
   * Operation is the type of operation which lead to this ManagedFieldsEntry being
   * created. The only valid values for this field are 'Apply' and 'Update'.
   */
  operation: string;
  /**
   * Subresource is the name of the subresource used to update that object, or empty
   * string if the object was updated through the main resource. The value of this
   * field is used to distinguish between managers, even if they share the same name.
   * For example, a status update will be distinct from a regular update using the
   * same manager name. Note that the APIVersion field is not related to the
   * Subresource field and it always corresponds to the version of the main resource.
   */
  subresource: string;
  /**
   * Time is the timestamp of when the ManagedFields entry was added.The timestamp
   * will also be updated if a field is added, the manager changes any of the owned
   * fields value or removes a field. The timestamp does not update when a field is
   * removed from the entry because another manager took it over.
   */
  timestamp: string;
}

/**
 * @deprecated For backwards compatibility, please use KubeManagedFieldsEntry
 */
export interface KubeManagedFields extends KubeManagedFieldsEntry {}

/**
 * @deprecated For backwards compatibility, please use KubeObject
 */
export type KubeObjectIface = any;

export type Time = number | string | null;

/** Fields shared by Kubernetes resource conditions. */
export interface BaseCondition {
  lastTransitionTime?: Time;
  message?: string;
  /** Unique, one-word, CamelCase reason for the condition's last transition. */
  reason?: string;
  /** Status of the condition, one of True, False, Unknown. */
  status: string;
  type: string;
}

export interface PodCondition extends BaseCondition {
  lastProbeTime: Time;
}

export interface NodeCondition extends BaseCondition {
  lastHeartbeatTime: string;
}

/** Conditions on workloads that report when their state was last updated. */
export interface WorkloadCondition extends BaseCondition {
  lastUpdateTime?: Time;
}

// @todo: Migrate condition-bearing models for Gateway, Namespace, Service, PodGroup, Deployment,
// DaemonSet, StatefulSet, and Job away from the generic KubeCondition union as they need precise types.
/** A pod, node, or workload condition with resource-specific timestamp fields preserved. */
export type KubeCondition = (PodCondition | NodeCondition | WorkloadCondition) & {
  lastProbeTime?: Time;
  lastUpdateTime?: Time;
  lastHeartbeatTime?: string;
};

/**
 *
 * @link https://kubernetes.io/docs/reference/generated/kubernetes-api/v1.27/#container-v1-core
 */
export interface KubeContainer {
  /**
   * Arguments to the entrypoint. The container image's CMD is used if this is not provided.
   * Variable references $(VAR_NAME) are expanded using the container's environment.
   * If a variable cannot be resolved, the reference in the input string will be unchanged.
   * Double $$ are reduced to a single $, which allows for escaping the $(VAR_NAME)
   * syntax: i.e. "$$(VAR_NAME)" will produce the string literal "$(VAR_NAME)".
   * Escaped references will never be expanded, regardless of whether the variable exists or not.
   * Cannot be updated.
   *
   * @see {@link https://kubernetes.io/docs/tasks/inject-data-application/define-command-argument-container/#running-a-command-in-a-shell | more information}
   */
  args?: string[];
  /**
   * Entrypoint array. Not executed within a shell. The container image's ENTRYPOINT is used if
   * this is not provided. Variable references $(VAR_NAME) are expanded using the container's environment.
   * If a variable cannot be resolved, the reference in the input string will be unchanged.
   * Double $$ are reduced to a single $, which allows for escaping the $(VAR_NAME)
   * syntax: i.e. "$$(VAR_NAME)" will produce the string literal "$(VAR_NAME)".
   * Escaped references will never be expanded, regardless of whether the variable exists or not.
   * Cannot be updated.
   *
   * @see {@link https://kubernetes.io/docs/tasks/inject-data-application/define-command-argument-container/#running-a-command-in-a-shell | more information}
   */
  command?: string[];

  /** Container lifecycle options, when explicitly configured. */
  lifecycle?: {
    preStop?: Record<string, unknown>;
    postStart?: Record<string, unknown>;
    /** Signal sent when stopping the container, overriding the image's stop signal. */
    stopSignal?: string;
  };
  /** Security options explicitly set on this container. */
  securityContext?: {
    /** Cgroup filesystem access requested for v1.38 CgroupOptions. */
    cgroupOptions?: {
      /** The cgroup filesystem mount mode, such as `ReadOnly` or `ReadWrite`. */
      mountMode?: string;
    };
    /** Seccomp profile selected for the container. */
    seccompProfile?: {
      /** Profile kind, including the v1.38 `OCI` value. */
      type: string;
      /** Node-local profile path for the `Localhost` type. */
      localhostProfile?: string;
      /** OCI artifact and optional merge base for the `OCI` type. */
      oci?: {
        /** Digest-pinned OCI artifact reference. */
        ref: string;
        /** Profile intersected with the pulled profile. */
        baseProfile?: {
          /** Base profile kind. */
          type: string;
          /** Node-local base profile path for the `Localhost` type. */
          localhostProfile?: string;
        };
      };
    };
    /** Preserve unrelated security fields from the Kubernetes API. */
    [key: string]: unknown;
  };

  /** List of environment variables to set in the container. Cannot be updated. */
  env?: {
    /** Name of the environment variable. Must be a C_IDENTIFIER. */
    name: string;
    /**
     * Variable references $(VAR_NAME) are expanded using the previously defined environment variables
     * in the container and any service environment variables. If a variable cannot be resolved, the
     * reference in the input string will be unchanged. Double $$ are reduced to a single $, which
     * allows for escaping the $(VAR_NAME) syntax: i.e. "$$(VAR_NAME)" will produce the
     * string literal "$(VAR_NAME)". Escaped references will never be expanded, regardless of whether
     * the variable exists or not. Defaults to "".
     */
    value?: string;
    /** Source for the environment variable's value. Cannot be used if value is not empty. */
    valueFrom?: {
      /** Selects a key of a ConfigMap. */
      configMapKeyRef?: {
        /** The key to select. */
        key: string;
        /** Name of the referent. */
        name: string;
        /** Specify whether the ConfigMap or its key must be defined */
        optional?: boolean;
      };
      /**
       * Selects a field of the pod: supports metadata.name, metadata.namespace, `metadata.labels['<KEY>']`,
       * `metadata.annotations['<KEY>']`, spec.nodeName, spec.serviceAccountName, status.hostIP,
       * status.podIP, status.podIPs.
       */
      fieldRef?: {
        /** Version of the schema the FieldPath is written in terms of, defaults to "v1". */
        apiVersion: string;
        /** Path of the field to select in the specified API version. */
        fieldPath: string;
      };
      /**
       * Selects a resource of the container: only resources limits and requests
       * (limits.cpu, limits.memory, limits.ephemeral-storage, requests.cpu, requests.memory
       *  and requests.ephemeral-storage) are currently supported.
       */
      resourceFieldRef?: {
        /** Container name: required for volumes, optional for env vars */
        containerName?: string;
        /**
         * Specifies the output format of the exposed resources, defaults to "1".
         *
         * @see {@link https://kubernetes.io/docs/reference/generated/kubernetes-api/v1.27/#quantity-resource-core | Quantity}
         */
        divisor?: string;
        /** Required: resource to select */
        resource: string;
      };
      /** Selects a key of a secret in the pod's namespace */
      secretKeyRef?: {
        /** The key of the secret to select from. Must be a valid secret key. */
        key: string;
        /** Name of the referent. */
        name: string;
        /** Specify whether the Secret or its key must be defined */
        optional?: boolean;
      };
    };
  }[];
  envFrom?: {
    /** SecretEnvSource	The Secret to select from */
    secretRef?: {
      /** Name of the referent. */
      name: string;
      /** Specify whether the Secret must be defined */
      optional?: boolean;
    };
    configMapRef?: {
      /** Name of the referent. */
      name: string;
      /** Specify whether the ConfigMap must be defined */
      optional?: boolean;
    };
    /** An optional identifier to prepend to each key in the ConfigMap. Must be a C_IDENTIFIER. */
    prefix?: string;
  }[];

  /**
   * Container image name. This field is optional to allow higher level config management to
   * default or override container images in workload controllers like Deployments and StatefulSets.
   *
   * @see {@link https://kubernetes.io/docs/concepts/containers/images | more info}
   */
  image: string;

  /**
   * Image pull policy. One of Always, Never, IfNotPresent. Defaults to Always if :latest tag is
   * specified, or IfNotPresent otherwise. Cannot be updated.
   *
   * @see {@link https://kubernetes.io/docs/concepts/containers/images#updating-images | more info}
   */
  imagePullPolicy: string;

  /**
   * Actions that the management system should take in response to container lifecycle events.
   * Cannot be updated.
   *
   * @see {@link https://kubernetes.io/docs/concepts/containers/container-lifecycle-hooks/ | more info}
   */
  lifecycle?: KubeContainerLifecycle;

  /**
   * Periodic probe of container liveness. Container will be restarted if the probe fails.
   * Cannot be updated.
   *
   * @see {@link https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle#container-probes | more info}
   */
  livenessProbe?: KubeContainerProbe;

  /**
   * Name of the container specified as a DNS_LABEL.
   * Each container in a pod must have a unique name (DNS_LABEL).
   *
   * Cannot be updated.
   */
  name: string;

  /**
   * List of ports to expose from the container. Not specifying a port here DOES NOT prevent that
   * port from being exposed. Any port which is listening on the default "0.0.0.0" address inside
   * a container will be accessible from the network. Modifying this array with strategic merge
   * patch may corrupt the data. For more information See https://github.com/kubernetes/kubernetes/issues/108255.
   *
   * Cannot be updated.
   *
   * https://kubernetes.io/docs/reference/generated/kubernetes-api/v1.27/#containerport-v1-core
   */
  ports?: {
    /** Number of port to expose on the pod's IP address. This must be a valid port number, 0 < x < 65536. */
    containerPort: number;
    /** What host IP to bind the external port to. */
    hostIP?: string;
    /**
     * Number of port to expose on the host. If specified, this must be a valid port number, 0 < x < 65536.
     * If HostNetwork is specified, this must match ContainerPort. Most containers do not need this.
     */
    hostPort?: number;
    /** If specified, this must be an IANA_SVC_NAME and unique within the pod. Each named port in a pod must have a unique name. Name for the port that can be referred to by services. */
    name?: string;
    /** Protocol for port. Must be UDP, TCP, or SCTP. Defaults to "TCP". */
    protocol?: string;
  }[];
  /**
   * Periodic probe of container service readiness. Container will be removed from service endpoints
   * if the probe fails.
   *
   * Cannot be updated.
   *
   * @see {@link https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle#container-probes | more info}
   */
  readinessProbe?: KubeContainerProbe;
  /** Resources resize policy for the container. */
  resizePolicy?: {
    /**
     * Name of the resource to which this resource resize policy applies.
     * Supported values: cpu, memory.
     */
    resourceName: string;
    /**
     * Restart policy to apply when specified resource is resized.
     * If not specified, it defaults to NotRequired.
     */
    restartPolicy?: string;
  }[];
  /**
   * Compute Resources required by this container. Cannot be updated.
   *
   * @see {@link https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/ | more info}
   *
   * https://kubernetes.io/docs/reference/generated/kubernetes-api/v1.27/#resourcerequirements-v1-core
   */
  resources?: {
    claims?: {
      /**
       * Name must match the name of one entry in pod.spec.resourceClaims of the Pod where
       * this field is used. It makes that resource available inside a container.
       */
      name: string;
      request?: string;
    }[];
    /**
     * Limits describes the maximum amount of compute resources allowed.
     *
     * @see {@link https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/ | more info}
     *
     * Can also have hugpages like: "hugepages-2Mi": "100Mi" // Requesting 100 Mebibytes of 2 MiB HugePages
     */
    limits?: {
      /** example "100m", 100 milliCPU (0.1 CPU core) */
      cpu?: string;
      /** example , "256Mi" 256 Mebibytes */
      memory?: string;
    };
    requests?: {
      /** example "500m", 500 milliCPU (0.5 CPU core) */
      cpu?: string;
      /** example , "1Gi" 1 Gibibyte */
      memory?: string;
    };
  };

  /**
   * RestartPolicy defines the restart behavior of individual containers in a pod. This field may only be
   * set for init containers, and the only allowed value is "Always". For non-init containers or when this
   * field is not specified, the restart behavior is defined by the Pod's restart policy and the container
   * type. Setting the RestartPolicy as "Always" for the init container will have the following effect: this
   * init container will be continually restarted on exit until all regular containers have terminated.
   * Once all regular containers have completed, all init containers with restartPolicy "Always" will be
   * shut down. This lifecycle differs from normal init containers and is often referred to as a "sidecar"
   * container. Although this init container still starts in the init container sequence, it does not wait for
   * the container to complete before proceeding to the next init container. Instead, the next init
   * container starts immediately after this init container is started, or after any startupProbe has
   * successfully completed.
   */
  restartPolicy?: string;

  /**
   * SecurityContext defines the security options the container should be run with. If set,
   * the fields of SecurityContext override the equivalent fields of PodSecurityContext.
   *
   * @see {@link https://kubernetes.io/docs/tasks/configure-pod-container/security-context/ | more info}
   */
  securityContext?: KubeSecurityContext;

  /**
   * StartupProbe indicates that the Pod has successfully initialized. If specified, no other
   * probes are executed until this completes successfully. If this probe fails, the Pod will
   * be restarted, just as if the livenessProbe failed. This can be used to provide different
   * probe parameters at the beginning of a Pod's lifecycle, when it might take a long time
   * to load data or warm a cache, than during steady-state operation. Cannot be updated.
   *
   * @see {@link https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle#container-probes | more info}
   */
  startupProbe?: KubeContainerProbe;

  /**
   * Path at which the file to which the container's termination message will be written is mounted
   * into the container's filesystem. Message written is intended to be brief final status, such as
   * an assertion failure message. Will be truncated by the node if greater than 4096 bytes.
   * The total message length across all containers will be limited to 12kb.
   * Defaults to /dev/termination-log.
   *
   * Cannot be updated.
   */
  terminationMessagePath?: string;

  /**
   * Indicate how the termination message should be populated. File will use the contents of
   * terminationMessagePath to populate the container status message on both success and failure.
   * FallbackToLogsOnError will use the last chunk of container log output if the termination message
   * file is empty and the container exited with an error. The log output is limited to 2048 bytes or
   * 80 lines, whichever is smaller. Defaults to File.
   *
   * Cannot be updated.
   */
  terminationMessagePolicy?: string;

  volumeMounts?: {
    name: string;
    readOnly: boolean;
    mountPath: string;
  }[];

  /**
   * Whether this container should allocate a buffer for stdin in the container runtime.
   * If this is not set, reads from stdin in the container will always result in EOF.
   *
   * Default is false.
   */
  stdin?: boolean;
  /**
   * Whether the container runtime should close the stdin channel after it has been opened
   * by a single attach. When stdin is true the stdin stream will remain open across
   * multiple attach sessions. If stdinOnce is set to true, stdin is opened on container start,
   * is empty until the first client attaches to stdin, and then remains open and accepts data
   * until the client disconnects, at which time stdin is closed and remains closed until the
   * container is restarted. If this flag is false, a container processes that reads from stdin
   * will never receive an EOF.
   *
   * Default is false
   */
  stdinOnce?: boolean;
  /**
   * Whether this container should allocate a TTY for itself, also requires
   * 'stdin' to be true.
   *
   * Default is false.
   */
  tty?: boolean;
  /**
   * volumeDevices is the list of block devices to be used by the container.
   *
   * patch strategy: merge
   * patch merge key: devicePath
   */
  volumeDevices?: {
    /** devicePath is the path inside of the container that the device will be mapped to. */
    devicePath: string;
    /** name must match the name of a persistentVolumeClaim in the pod */
    name: string;
  }[];
  /**
   * Container's working directory. If not specified, the container runtime's default
   * will be used, which might be configured in the container image.
   * Cannot be updated.
   */
  workingDir?: string;
  /**
   * If set, the name of the container from the pod spec that this ephemeral
   * container targets. The ephemeral container will be run in the namespaces
   * (IPC, PID, etc.) of this container. If not set, the ephemeral container
   * uses the namespaces configured in the Pod spec.
   *
   * The container runtime must support this feature.
   * Only applies to ephemeral containers.
   */
  targetContainerName?: string;
}

export interface KubeLifecycleHandler {
  exec?: {
    command?: string[];
  };
  httpGet?: {
    host?: string;
    httpHeaders?: {
      name: string;
      value: string;
    }[];
    path?: string;
    port: number | string;
    scheme?: string;
  };
  tcpSocket?: {
    host?: string;
    port: number | string;
  };
  sleep?: {
    seconds: number;
  };
}

export interface KubeContainerLifecycle {
  postStart?: KubeLifecycleHandler;
  preStop?: KubeLifecycleHandler;
  stopSignal?: string;
}

export interface KubeSecurityContext {
  allowPrivilegeEscalation?: boolean;
  appArmorProfile?: {
    localhostProfile?: string;
    type: string;
  };
  capabilities?: {
    add?: string[];
    drop?: string[];
  };
  privileged?: boolean;
  procMount?: string;
  readOnlyRootFilesystem?: boolean;
  runAsGroup?: number;
  runAsNonRoot?: boolean;
  runAsUser?: number;
  seLinuxOptions?: {
    level?: string;
    role?: string;
    type?: string;
    user?: string;
  };
  seccompProfile?: {
    localhostProfile?: string;
    type: string;
  };
  windowsOptions?: {
    gmsaCredentialSpec?: string;
    gmsaCredentialSpecName?: string;
    hostProcess?: boolean;
    runAsUserName?: string;
  };
}

export interface KubeContainerProbe {
  exec?: {
    command?: string[];
  };
  grpc?: {
    port: number;
    service?: string;
  };
  httpGet?: {
    host?: string;
    httpHeaders?: {
      name: string;
      value: string;
    }[];
    path?: string;
    port: number | string;
    scheme?: string;
  };
  tcpSocket?: {
    host?: string;
    port: number | string;
  };
  initialDelaySeconds?: number;
  timeoutSeconds?: number;
  periodSeconds?: number;
  successThreshold?: number;
  failureThreshold?: number;
  terminationGracePeriodSeconds?: number;
}

export interface LabelSelector {
  matchExpressions?: {
    key: string;
    operator: string;
    values: string[];
  }[];
  matchLabels?: {
    [key: string]: string;
  };
}

export interface KubeMetrics {
  metadata: KubeMetadata;
  usage: {
    cpu: string;
    memory: string;
  };
  status: {
    capacity: {
      cpu: string;
      memory: string;
    };
  };
}

export interface ContainerState {
  running: {
    startedAt: string;
  };
  terminated: {
    containerID: string;
    exitCode: number;
    finishedAt: string;
    message?: string;
    reason: string;
    signal?: number;
    startedAt: string;
  };
  waiting: {
    message?: string;
    reason: string;
  };
}

/** The health of one device or resource allocated to a container. */
export interface ResourceHealth {
  /**
   * For DRA devices: the device's first CDI device ID, or `<driver>/<pool>/<device>` when
   * the driver gives none.
   */
  resourceID: string;
  /** Unknown when the kubelet cannot tell, for example after the driver stopped. */
  health?: 'Healthy' | 'Unhealthy' | 'Unknown';
  /** The reason the driver gave, such as an ECC error count. */
  message?: string;
}

/** The health of the devices behind one resource or claim of a container. */
export interface ResourceStatus {
  /**
   * For DRA devices: `claim:<name>` or `claim:<name>/<request>`, where the name is the one
   * the Pod spec gives the claim.
   */
  name: string;
  /** One entry per device. */
  resources?: ResourceHealth[];
}

export interface KubeContainerStatus {
  containerID?: string;
  image: string;
  imageID: string;
  name: string;
  ready: boolean;
  restartCount: number;
  lastState: Partial<ContainerState>;
  state: Partial<ContainerState>;
  started?: boolean;
  /** The health that device plugins and DRA drivers report for the container's devices. */
  allocatedResourcesStatus?: ResourceStatus[];
}
