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

import { Base64 } from 'js-base64';
import { patch, post } from './api/v1/clusterRequests';
import type { StreamArgs, StreamResultsCb } from './api/v1/streamingApi';
import { stream } from './api/v1/streamingApi';
import type { KubeContainer, KubeContainerStatus, PodCondition, Time } from './cluster';
import type { KubeObjectInterface } from './KubeObject';
import { KubeObject } from './KubeObject';
import type { WorkloadHealthCategory } from './Workload';

/** The securityContext fields that the Pod Security Standards check on a debug container. */
interface DebugContainerSecurityContext {
  allowPrivilegeEscalation?: boolean;
  capabilities?: { add?: string[]; drop?: string[] };
  runAsNonRoot?: boolean;
  runAsUser?: number;
  runAsGroup?: number;
  seccompProfile?: { type: string; localhostProfile?: string };
}

type ContainerWithSecurityContext = KubeContainer & {
  securityContext?: DebugContainerSecurityContext;
};

/**
 * Builds the securityContext for a debug (ephemeral) container from the container it debugs.
 *
 * Without it, adding a debug container is rejected in namespaces that enforce the
 * "restricted" Pod Security Standard. A pod admitted there already has containers that
 * disallow privilege escalation, drop all capabilities and run as non-root, so the debug
 * container copies those restrictions. Containers that don't set them (e.g. in namespaces
 * without that policy) produce no securityContext, keeping the debug container unchanged.
 *
 * @param spec - The spec of the pod being debugged.
 * @param targetContainerName - The container being debugged. Falls back to the first container.
 * @returns The securityContext to set, or undefined if there is nothing to copy.
 */
function getDebugContainerSecurityContext(
  spec: KubePodSpec | undefined,
  targetContainerName?: string
): DebugContainerSecurityContext | undefined {
  const containers: ContainerWithSecurityContext[] = [
    ...(spec?.containers || []),
    ...(spec?.initContainers || []),
  ];
  const source =
    containers.find(container => container.name === targetContainerName) ?? containers[0];
  const sourceContext = source?.securityContext;
  if (!sourceContext) {
    return undefined;
  }

  const securityContext: DebugContainerSecurityContext = {};
  if (sourceContext.allowPrivilegeEscalation === false) {
    securityContext.allowPrivilegeEscalation = false;
  }
  if (sourceContext.capabilities?.drop?.some(capability => capability.toUpperCase() === 'ALL')) {
    securityContext.capabilities = { drop: ['ALL'] };
  }
  // An Unconfined profile is never required by the restricted policy, and copying it would
  // override a RuntimeDefault profile the debug container otherwise inherits from the pod.
  if (sourceContext.seccompProfile && sourceContext.seccompProfile.type !== 'Unconfined') {
    securityContext.seccompProfile = sourceContext.seccompProfile;
  }

  const podContext = (spec as { securityContext?: DebugContainerSecurityContext } | undefined)
    ?.securityContext;
  if (sourceContext.runAsNonRoot ?? podContext?.runAsNonRoot) {
    securityContext.runAsNonRoot = true;
    // Debug images such as busybox run as root by default, which runAsNonRoot rejects,
    // so run as the same user as the debugged container when it sets one.
    if (sourceContext.runAsUser !== undefined) {
      securityContext.runAsUser = sourceContext.runAsUser;
    }
    if (sourceContext.runAsGroup !== undefined) {
      securityContext.runAsGroup = sourceContext.runAsGroup;
    }
  }

  return Object.keys(securityContext).length > 0 ? securityContext : undefined;
}

/** Container waiting/terminated reasons that represent a genuine failure rather than normal startup. */
const POD_FAILED_CONTAINER_REASONS = [
  'CrashLoopBackOff',
  'ImagePullBackOff',
  'ErrImagePull',
  'ErrImageNeverPull',
  'InvalidImageName',
  'CreateContainerError',
  'CreateContainerConfigError',
  'RunContainerError',
  'OOMKilled',
  'Error',
  'ContainerCannotRun',
  'DeadlineExceeded',
];

export interface KubeVolume {
  name: string;
  [volumeName: string]: any;
}

export interface PodResourceClaim {
  name: string;
  resourceClaimName?: string;
  resourceClaimTemplateName?: string;
}

export interface PodResourceClaimStatus {
  name: string;
  resourceClaimName?: string;
}

export interface PodExtendedResourceClaimStatus {
  resourceClaimName: string;
  requestMappings: {
    containerName: string;
    resourceName: string;
    requestName: string;
  }[];
}

export interface PodResourceRequirements {
  /**
   * Maximum quantities for each Pod-level resource, keyed by resource name and
   * encoded as Kubernetes quantity strings such as `1` or `2Gi`.
   */
  limits?: Record<string, string>;
  /**
   * Minimum quantities reserved for the Pod, keyed by resource name and encoded as
   * Kubernetes quantity strings. This field is independent of `limits`.
   */
  requests?: Record<string, string>;
}

export interface PodClaimReference {
  source: 'claim' | 'template' | 'extendedResource';
  podClaimName?: string;
  claimName?: string;
  templateName?: string;
  containers: string[];
}

export interface KubePodSpec {
  containers: KubeContainer[];
  /**
   * Compute resources requested and limited for the Pod as a whole. This is separate
   * from each container's `resources` field and may be absent on older clusters or
   * when Pod-level resources are disabled.
   */
  resources?: PodResourceRequirements;
  nodeName: string;
  nodeSelector?: {
    [key: string]: string;
  };
  initContainers?: KubeContainer[];
  ephemeralContainers?: KubeContainer[];
  readinessGates?: {
    conditionType: string;
  }[];
  volumes?: KubeVolume[];
  serviceAccountName?: string;
  serviceAccount?: string;
  priority?: number;
  priorityClassName?: string;
  runtimeClassName?: string;
  /** Resources reserved for the pod sandbox, populated from its RuntimeClass at admission. */
  overhead?: Record<string, string>;
  terminationGracePeriodSeconds?: number;
  tolerations?: any[];
  restartPolicy?: string;
  /**
   * The scheduling group this Pod belongs to. Set only when the GenericWorkload
   * feature gate is enabled on the cluster.
   */
  schedulingGroup?: {
    podGroupName: string;
  };
  resourceClaims?: PodResourceClaim[];
}

export interface KubePod extends KubeObjectInterface {
  spec: KubePodSpec;
  status: {
    conditions: PodCondition[];
    containerStatuses: KubeContainerStatus[];
    initContainerStatuses?: KubeContainerStatus[];
    ephemeralContainerStatuses?: KubeContainerStatus[];
    hostIP?: string;
    hostIPs?: { ip: string }[];
    podIPs?: { ip: string }[];
    message?: string;
    phase: string;
    qosClass?: string;
    reason?: string;
    nominatedNodeName?: string;
    startTime: Time;
    /** Pod-level resources applied by the kubelet, when reported during resize. */
    resources?: PodResourceRequirements;
    resourceClaimStatuses?: PodResourceClaimStatus[];
    extendedResourceClaimStatus?: PodExtendedResourceClaimStatus;
    [other: string]: any;
  };
}

export interface ExecOptions extends StreamArgs {
  command?: string[];
}

export interface LogOptions {
  /** The number of lines to display from the end side of the log */
  tailLines?: number;
  /** Only return logs newer than this many seconds. Leave unset to not limit by time. */
  sinceSeconds?: number;
  /** Whether to show the logs from previous runs of the container (only for restarted containers) */
  showPrevious?: boolean;
  /** Whether to show the timestamps in the logs */
  showTimestamps?: boolean;
  /** Whether to follow the log stream */
  follow?: boolean;
  /** Whether to prettify JSON logs with formatted indentation */
  prettifyLogs?: boolean;
  /** Whether to format JSON string values by unescaping string literals */
  formatJsonValues?: boolean;
  /** Callback to be called when the reconnection attempts stop */
  onReconnectStop?: () => void;
}

/**@deprecated
 * Use `container: string, onLogs: StreamResultsCb, logsOptions: LogOptions`
 * */
type oldGetLogs = (
  container: string,
  tailLines: number,
  showPrevious: boolean,
  onLogs: StreamResultsCb
) => () => void;
type newGetLogs = (
  container: string,
  onLogs: LogStreamResultsCb,
  logsOptions: LogOptions
) => () => void;
type LogStreamResultsCb = (result: { logs: string[]; hasJsonLogs: boolean }) => void;

type PodDetailedStatus = {
  restarts: number;
  reason: string;
  message: string;
  totalContainers: number;
  readyContainers: number;
  lastRestartDate: Date;
};

class Pod extends KubeObject<KubePod> {
  static kind = 'Pod';
  static apiName = 'pods';
  static apiVersion = 'v1';
  static isNamespaced = true;

  protected detailedStatusCache: Partial<{ resourceVersion: string; details: PodDetailedStatus }>;

  constructor(jsonData: KubePod, cluster?: string) {
    super(jsonData, cluster);
    this.detailedStatusCache = {};
  }

  get spec(): KubePod['spec'] {
    return this.jsonData.spec;
  }

  get status(): KubePod['status'] {
    return this.jsonData.status;
  }

  get resourceClaims(): PodClaimReference[] {
    const containers = [...(this.spec?.initContainers ?? []), ...(this.spec?.containers ?? [])];
    const containersUsing = (claim: string) =>
      containers
        .filter(container => container.resources?.claims?.some(used => used.name === claim))
        .map(container => container.name);

    const references: PodClaimReference[] = (this.spec?.resourceClaims ?? []).map(claim => {
      if (claim.resourceClaimName) {
        return {
          source: 'claim',
          podClaimName: claim.name,
          claimName: claim.resourceClaimName,
          containers: containersUsing(claim.name),
        };
      }
      return {
        source: 'template',
        podClaimName: claim.name,
        claimName: this.status?.resourceClaimStatuses?.find(status => status.name === claim.name)
          ?.resourceClaimName,
        templateName: claim.resourceClaimTemplateName,
        containers: containersUsing(claim.name),
      };
    });

    const extended = this.status?.extendedResourceClaimStatus;
    if (extended?.resourceClaimName) {
      references.push({
        source: 'extendedResource',
        claimName: extended.resourceClaimName,
        containers: [
          ...new Set((extended.requestMappings ?? []).map(mapping => mapping.containerName)),
        ],
      });
    }
    return references;
  }

  evict() {
    const url = `/api/v1/namespaces/${this.getNamespace()}/pods/${this.getName()}/eviction`;
    return post(
      url,
      {
        metadata: {
          name: this.getName(),
          namespace: this.getNamespace(),
        },
      },
      true,
      { cluster: this._clusterName }
    );
  }

  getLogs(...args: Parameters<oldGetLogs | newGetLogs>): () => void {
    if (args.length > 3) {
      console.warn(
        "This Pod's getLogs use will soon be deprecated! Please double check how to call the getLogs function."
      );
      const [container, tailLines, showPrevious, onLogs] = args as Parameters<oldGetLogs>;
      return this.getLogs(container, onLogs!, {
        tailLines: tailLines,
        showPrevious: showPrevious,
      });
    }

    let isReconnecting = true; // Flag to track reconnection attempts
    const [container, onLogs, logsOptions] = args as Parameters<newGetLogs>;
    const {
      tailLines = 100,
      sinceSeconds,
      showPrevious = false,
      showTimestamps = false,
      follow = true,
      prettifyLogs = false,
      formatJsonValues = false,
      onReconnectStop,
    } = logsOptions;

    let logs: string[] = [];
    let hasJsonLogs = false;
    let pending = '';
    let decoder = new TextDecoder();
    let url = `/api/v1/namespaces/${this.getNamespace()}/pods/${this.getName()}/log?container=${container}&previous=${showPrevious}&timestamps=${showTimestamps}&follow=${follow}`;

    // Negative tailLines parameter fetches all logs. If it's non negative it fetches
    // the tailLines number of logs.
    if (tailLines !== -1) {
      url += `&tailLines=${tailLines}`;
    }

    if (sinceSeconds !== undefined && sinceSeconds > 0) {
      url += `&sinceSeconds=${sinceSeconds}`;
    }

    const unescapeMap: Record<string, string> = {
      '\\r\\n': '\r\n',
      '\\n': '\n',
      '\\t': '\t',
      '\\"': '"',
      "\\'": "'",
      '\\\\': '\\',
    };

    function unescapeStringLiterals(str: string): string {
      // Single-pass replacement so an escaped backslash followed by n/t/etc. (e.g. \\n)
      // is unescaped to \n rather than \<newline>.
      return str.replace(/\\(?:r\\n|n|t|"|'|\\)/g, match => unescapeMap[match] ?? match);
    }

    function prettifyLogLine(logLine: string): string {
      try {
        const jsonMatch = logLine.match(/(\{.*\})/);
        if (!jsonMatch) return logLine;

        const jsonStr = jsonMatch[1];
        const jsonObj = JSON.parse(jsonStr);

        const prettyJson = JSON.stringify(jsonObj, null, 2);
        const terminalReadyJson = formatJsonValues
          ? unescapeStringLiterals(prettyJson)
          : prettyJson;

        if (showTimestamps) {
          const timestamp = logLine.slice(0, jsonMatch.index).trim();
          return timestamp ? `${timestamp}\n${terminalReadyJson}\n` : `${terminalReadyJson}\n`;
        } else {
          return `${terminalReadyJson}\n`;
        }
      } catch {
        return logLine; // Return original log line if parsing fails
      }
    }

    function pushLine(line: string) {
      const jsonMatch = line.trim().match(/(\{.*\})/);
      if (jsonMatch) hasJsonLogs = true;
      logs.push(hasJsonLogs && prettifyLogs ? prettifyLogLine(line) : line);
    }

    function flushPending() {
      pending += decoder.decode();

      if (pending === '') return;

      pushLine(pending);
      pending = '';
      onLogs({ logs, hasJsonLogs });
    }

    function onResults(item: string) {
      if (!item) return;

      // Decode as a stream: the backend base64-encodes each message on its own, so a
      // multibyte character can be split across two of them.
      const decodedLog = decoder.decode(Base64.toUint8Array(item), { stream: true });
      if (!decodedLog) return;

      const chunks = decodedLog.split('\n');
      const unfinishedLine = chunks.pop() ?? '';

      if (chunks.length > 0) {
        chunks[0] = pending + chunks[0];
        pending = '';
        chunks.forEach(chunk => pushLine(`${chunk}\n`));
      }

      pending += unfinishedLine;
      onLogs({ logs, hasJsonLogs });
    }

    const { cancel } = stream(url, onResults, {
      cluster: this.cluster,
      isJson: false,
      connectCb: () => {
        logs = [];
        hasJsonLogs = false;
        pending = '';
        decoder = new TextDecoder();
      },
      /**
       * This callback is called when the connection is closed. It then check
       * if the connection was closed due to an error or not. If it was closed
       * due to an error, it stops further reconnection attempts.
       */
      failCb: () => {
        flushPending();

        // If it's a reconnection attempt, stop further reconnection attempts
        if (follow && isReconnecting) {
          isReconnecting = false;

          // If the onReconnectStop callback is provided, call it
          if (onReconnectStop) {
            onReconnectStop();
          }
        }
      },
    });

    return cancel;
  }

  attach(container: string, onAttach: StreamResultsCb, options: StreamArgs = {}) {
    const url = `/api/v1/namespaces/${this.getNamespace()}/pods/${this.getName()}/attach?container=${container}&stdin=true&stderr=true&stdout=true&tty=true`;
    const additionalProtocols = [
      'v4.channel.k8s.io',
      'v3.channel.k8s.io',
      'v2.channel.k8s.io',
      'channel.k8s.io',
    ];

    return stream(url, onAttach, {
      cluster: this.cluster,
      additionalProtocols,
      isJson: false,
      ...options,
    });
  }

  exec(container: string, onExec: StreamResultsCb, options: ExecOptions = {}) {
    const { command = ['sh'], ...streamOpts } = options;
    const { tty = true, stdin = true, stdout = true, stderr = true } = streamOpts;
    const commandStr = command.map(item => '&command=' + encodeURIComponent(item)).join('');
    const url = `/api/v1/namespaces/${this.getNamespace()}/pods/${this.getName()}/exec?container=${container}${commandStr}&stdin=${
      stdin ? 1 : 0
    }&stderr=${stderr ? 1 : 0}&stdout=${stdout ? 1 : 0}&tty=${tty ? 1 : 0}`;
    const additionalProtocols = [
      'v4.channel.k8s.io',
      'v3.channel.k8s.io',
      'v2.channel.k8s.io',
      'channel.k8s.io',
    ];

    return stream(url, onExec, {
      cluster: this.cluster,
      additionalProtocols,
      isJson: false,
      ...streamOpts,
    });
  }

  /**
   * Add an ephemeral container to the pod.
   * @param containerName - The name of the ephemeral container to add
   * @param image - The container image to use
   * @param command - Optional command to run in the container (defaults to ['sh'])
   * @param targetContainerName - Optional name of the container to target.
   *   When set, the ephemeral container shares the target's namespaces (PID, IPC, etc.).
   *   If undefined, no targeting is applied.
   * @returns Promise that resolves when the ephemeral container is added
   */
  async addEphemeralContainer(
    containerName: string,
    image: string,
    command: string[] = ['sh'],
    targetContainerName?: string
  ): Promise<void> {
    const securityContext = getDebugContainerSecurityContext(this.spec, targetContainerName);
    const ephemeralContainer: ContainerWithSecurityContext = {
      name: containerName,
      image,
      tty: true,
      stdin: true,
      stdinOnce: true,
      command,
      imagePullPolicy: 'IfNotPresent',
      ...(targetContainerName ? { targetContainerName } : {}),
      ...(securityContext ? { securityContext } : {}),
    };

    // Get current ephemeral containers
    const currentEphemeralContainers = this.spec?.ephemeralContainers || [];

    // Prepare the patch body
    const patchBody = {
      spec: {
        ephemeralContainers: [...currentEphemeralContainers, ephemeralContainer],
      },
    };

    const url = `/api/v1/namespaces/${this.getNamespace()}/pods/${this.getName()}/ephemeralcontainers`;

    await patch(url, patchBody, true, { cluster: this.cluster });
  }

  private getLastRestartDate(container: KubeContainerStatus, lastRestartDate: Date): Date {
    if (!!container.lastState?.terminated) {
      const terminatedDate = new Date(container.lastState.terminated.finishedAt);
      if (lastRestartDate.getTime() < terminatedDate.getTime()) {
        return terminatedDate;
      }
    }

    return lastRestartDate;
  }

  private isRestartableInitContainer(spec?: KubeContainer): boolean {
    return !!spec && (spec as any).restartPolicy === 'Always';
  }

  private isPodInitializedConditionTrue(status?: KubePod['status']): boolean {
    for (const c of status?.conditions ?? []) {
      if (c.type === 'Initialized' && c.status === 'True') {
        return true;
      }
    }
    return false;
  }

  private hasPodReadyCondition(conditions: PodCondition[]): boolean {
    for (const condition of conditions) {
      if (condition.type === 'Ready' && condition.status === 'True') {
        return true;
      }
    }
    return false;
  }

  // Implementation based on: https://github.com/kubernetes/kubernetes/blob/67216cfdd980cdd0234866d66a9ffe2ba3d8fcc4/pkg/printers/internalversion/printers.go#L891
  getDetailedStatus(): PodDetailedStatus {
    // We cache this data to avoid going through all this logic when nothing has changed
    if (
      !!this.detailedStatusCache.details &&
      this.detailedStatusCache.resourceVersion === this.jsonData.metadata.resourceVersion
    ) {
      return this.detailedStatusCache.details;
    }

    let restarts = 0;
    let restartableInitContainerRestarts = 0;
    let readyContainers = 0;
    let message = '';
    let lastRestartDate = new Date(0);
    let lastRestartableInitContainerRestartDate = new Date(0);

    let reason = this.status?.reason || this.status?.phase || 'Unknown';

    const initContainers: Record<string, KubeContainer> = {};
    let totalContainers = (this.spec?.containers ?? []).length;
    for (const ic of this.spec?.initContainers ?? []) {
      initContainers[ic.name] = ic;
      if (this.isRestartableInitContainer(ic)) {
        totalContainers++;
      }
    }

    let initializing = false;
    const initContainerStatuses = this.status?.initContainerStatuses ?? [];
    for (const i in initContainerStatuses) {
      const container = initContainerStatuses[i];
      restarts += container.restartCount;
      lastRestartDate = this.getLastRestartDate(container, lastRestartDate);

      if (
        container.lastState?.terminated !== null &&
        container.lastState?.terminated !== undefined
      ) {
        const terminatedDate = container.lastState.terminated?.finishedAt
          ? new Date(container.lastState.terminated?.finishedAt)
          : undefined;
        if (!!terminatedDate && lastRestartDate < terminatedDate) {
          lastRestartDate = terminatedDate;
        }
      }

      if (this.isRestartableInitContainer(initContainers[container.name])) {
        restartableInitContainerRestarts += container.restartCount;
        if (
          container.lastState?.terminated !== null &&
          container.lastState?.terminated !== undefined
        ) {
          const terminatedDate = container.lastState.terminated?.finishedAt
            ? new Date(container.lastState.terminated?.finishedAt)
            : undefined;
          if (!!terminatedDate && lastRestartableInitContainerRestartDate < terminatedDate) {
            lastRestartableInitContainerRestartDate = terminatedDate;
          }
        }
      }

      switch (true) {
        case container.state.terminated?.exitCode === 0:
          continue;
        case !!container.started && this.isRestartableInitContainer(initContainers[container.name]):
          if (container.ready) {
            readyContainers++;
          }
          continue;
        case !!container.state.terminated:
          if (!container.state.terminated!.reason) {
            if (container.state.terminated!.signal) {
              reason = `Init:Signal:${container.state.terminated!.signal}`;
            } else {
              reason = `Init:ExitCode:${container.state.terminated!.exitCode}`;
            }
          } else {
            reason = 'Init:' + container.state.terminated!.reason;
          }
          message = container.state.terminated!.message || '';
          initializing = true;
          break;
        case !!container.state.waiting?.reason &&
          container.state.waiting.reason !== 'PodInitializing':
          reason = 'Init:' + container.state.waiting!.reason;
          initializing = true;
          message = container.state.waiting!.message || '';
          break;
        default:
          reason = `Init:${i}/${(this.spec?.initContainers || []).length}`;
          initializing = true;
      }
      break;
    }

    if (!initializing || this.isPodInitializedConditionTrue(this.status)) {
      restarts = restartableInitContainerRestarts;
      lastRestartDate = lastRestartableInitContainerRestartDate;
      let hasRunning = false;
      // Reason and message of a container that exited with a non-zero code, if any
      let errorReason = '';
      let errorMessage = '';
      for (let i = (this.status?.containerStatuses?.length || 0) - 1; i >= 0; i--) {
        const container = this.status?.containerStatuses?.[i];

        restarts += container.restartCount;
        lastRestartDate = this.getLastRestartDate(container, lastRestartDate);

        if (!!container.state.waiting?.reason) {
          reason = container.state.waiting.reason;
          message = container.state.waiting.message || '';
        } else if (!!container.state.terminated) {
          if (!!container.state.terminated.reason) {
            reason = container.state.terminated.reason;
          } else if (container.state.terminated.signal) {
            reason = `Signal:${container.state.terminated.signal}`;
          } else {
            reason = `ExitCode:${container.state.terminated.exitCode}`;
          }
          message = container.state.terminated.message || '';
          if (container.state.terminated.exitCode !== 0) {
            errorReason = reason;
            errorMessage = message;
          }
        } else if (container.ready && !!container.state.running) {
          hasRunning = true;
          readyContainers++;
        }
      }

      // A "Completed" container should not hide a running or failed one, as in kubectl:
      // https://github.com/kubernetes/kubernetes/pull/124766
      if (reason === 'Completed') {
        if (hasRunning && this.hasPodReadyCondition(this.status?.conditions ?? [])) {
          reason = 'Running';
        } else if (errorReason) {
          reason = errorReason;
          message = errorMessage;
        } else if (hasRunning) {
          reason = 'NotReady';
        }
      }
    }

    // Instead of `pod.deletionTimestamp`. Important!
    const deletionTimestamp = this.metadata.deletionTimestamp;

    if (!!deletionTimestamp && this.status?.reason === 'NodeLost') {
      reason = 'Unknown';
    } else if (!!deletionTimestamp) {
      reason = 'Terminating';
    }

    const newDetails = {
      restarts,
      totalContainers,
      readyContainers,
      reason,
      lastRestartDate,
      message,
    };

    this.detailedStatusCache = {
      resourceVersion: this.jsonData.metadata.resourceVersion,
      details: newDetails,
    };

    return newDetails;
  }

  /**
   * Classifies the pod into a coarse health category for the Workloads overview
   * chart. Pods have no replica fields, so the replica-mismatch logic used for
   * other workloads can't apply. This relies on the same signals the Pods list
   * shows (phase, readiness, container state, deletionTimestamp) so the chart
   * and the list can't disagree. Terminating and Pending pods are treated as
   * transitional rather than failures.
   */
  getHealth(): WorkloadHealthCategory {
    // A lost node is reported as Unknown (unhealthy), matching getDetailedStatus.
    if (this.metadata.deletionTimestamp) {
      return this.status?.reason === 'NodeLost' ? 'failed' : 'transitional';
    }

    const phase = this.status?.phase;
    if (phase === 'Succeeded') {
      return 'healthy';
    }

    const containerStatuses = [
      ...(this.status?.containerStatuses || []),
      ...(this.status?.initContainerStatuses || []),
    ];
    // Failures surface either as a waiting reason (CrashLoopBackOff, ImagePull…)
    // or as the current terminated reason (Error, OOMKilled…). lastState is
    // intentionally ignored so a container that already recovered isn't flagged.
    const hasFailingContainer = containerStatuses.some(cs => {
      const terminated = cs.state?.terminated;
      // A container terminated with a non-zero exit code or signal is a failure
      // even when the reason is empty/unspecified, mirroring the ExitCode:/Signal:
      // handling in getDetailedStatus.
      if (terminated && (terminated.exitCode || terminated.signal)) {
        return true;
      }
      const reason = cs.state?.waiting?.reason || terminated?.reason;
      return !!reason && POD_FAILED_CONTAINER_REASONS.includes(reason);
    });
    if (phase === 'Failed' || hasFailingContainer) {
      return 'failed';
    }

    // Pending without a failing container is still starting up (scheduling,
    // ContainerCreating, PodInitializing, …).
    if (phase === 'Pending') {
      return 'transitional';
    }

    const isReady = (this.status?.conditions || []).some(
      condition => condition.type === 'Ready' && condition.status === 'True'
    );
    if (phase === 'Running') {
      return isReady ? 'healthy' : 'degraded';
    }

    // Unknown / NodeLost and anything else we can't place is treated as failed.
    return 'failed';
  }

  static getBaseObject(): KubePod {
    const baseObject = super.getBaseObject() as KubePod;
    baseObject.metadata = {
      ...baseObject.metadata,
      namespace: '',
      labels: { app: 'headlamp' },
    };
    baseObject.spec = {
      containers: [
        {
          name: '',
          image: '',
          ports: [{ containerPort: 80 }],
          imagePullPolicy: 'Always',
        },
      ],
      nodeName: '',
    };

    return baseObject;
  }
}

export default Pod;
