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

import { useMemo } from 'react';
import { request } from './api/v1/clusterRequests';
import type { QueryParameters } from './api/v1/queryParameters';
import type { ApiError } from './api/v2/ApiError';
import { getResourceClass } from './getResourceClass';
import type { KubeMetadata } from './KubeMetadata';
import { KubeObject } from './KubeObject';

export interface KubeEvent {
  type: string;
  reason: string;
  message: string;
  metadata: KubeMetadata;
  involvedObject: {
    kind: string;
    namespace: string;
    name: string;
    uid: string;
    apiVersion: string;
    resourceVersion: string;
    fieldPath: string;
  };
  [otherProps: string]: any;
}

/** When an event last happened, from whichever field the API server filled in. */
function lastOccurrenceOf(event: KubeEvent) {
  if (!!event.series) {
    return event.series.lastObservedTime;
  }

  return (
    event.lastTimestamp ||
    event.eventTime ||
    event.firstTimestamp ||
    event.metadata?.creationTimestamp
  );
}

class Event extends KubeObject<KubeEvent> {
  static kind = 'Event';
  static apiName = 'events';
  static apiVersion = 'v1';

  static isNamespaced = true;

  static useListForClusters = useEventListForClusters;
  static useWarningList = useEventWarningList;

  // Max number of events to fetch from the API
  private static maxEventsLimit = 2000;

  // Getter to get the max number of events that are to be fetched
  static get maxLimit() {
    return this.maxEventsLimit;
  }

  // Setter to set the max number of events that are to be fetched
  static set maxLimit(limit: number) {
    this.maxEventsLimit = limit;
  }

  get spec() {
    return this.getValue('spec');
  }

  get status() {
    return this.getValue('status');
  }

  get involvedObject() {
    return this.getValue('involvedObject');
  }

  get type() {
    return this.getValue('type');
  }

  get reason() {
    return this.getValue('reason');
  }

  get message() {
    return this.getValue('message');
  }

  get source() {
    return this.getValue('source');
  }

  get count() {
    const series = this.getValue('series');
    if (!!series) {
      return series.count;
    }

    return this.getValue('count');
  }

  get lastOccurrence() {
    return lastOccurrenceOf(this.jsonData);
  }

  get firstOccurrence() {
    const eventTime = this.getValue('eventTime');
    if (!!eventTime) {
      return eventTime;
    }

    const firstTimestamp = this.getValue('firstTimestamp');
    if (!!firstTimestamp) {
      return firstTimestamp;
    }

    const creationTimestamp = this.metadata.creationTimestamp;
    return creationTimestamp;
  }

  static async objectEvents(object: KubeObject) {
    const namespace = object.metadata.namespace;
    const name = object.metadata.name;
    const objectKind = object.kind;
    const cluster = object.cluster;

    let path = '/api/v1/events';
    const fieldSelector: { [key: string]: string } = {
      'involvedObject.kind': objectKind,
      'involvedObject.name': name,
    };

    // The kubelet records events about its Node with the node's name as the UID (up to
    // Kubernetes 1.34) or with no UID (1.35 on). From 1.37 it adds the Node's real UID once it
    // knows it (kubernetes/kubernetes#139921), but early events such as Starting still have
    // none, so a UID field selector would drop them. See kubernetes/kubernetes#138524.
    // This is only about the core Node: a custom resource can also be of kind Node.
    const isNode = objectKind === 'Node' && !object.jsonData?.apiVersion?.includes('/');
    if (object.metadata.uid && !isNode) {
      fieldSelector['involvedObject.uid'] = object.metadata.uid;
    }

    if (namespace) {
      path = `/api/v1/namespaces/${namespace}/events`;
      fieldSelector['involvedObject.namespace'] = namespace;
    }

    const queryParams = {
      fieldSelector: Object.keys(fieldSelector)
        .map(function (k) {
          return `${k}=${fieldSelector[k]}`;
        })
        .join(','),
      limit: this.maxLimit,
    };

    const response = await request(path, { cluster }, true, true, queryParams);

    if (isNode && object.metadata.uid) {
      // Still leave out events that name an earlier Node of the same name by its UID. The kubelet
      // doesn't refresh the UID it cached if its Node is deleted and recreated, so an event that
      // happened after this Node was created is kept whatever its UID.
      const createdAt = Date.parse(object.metadata.creationTimestamp ?? '');
      return response.items.filter((event: KubeEvent) => {
        // The kind and name selector also matches a custom resource of kind Node, whose
        // apiVersion names its API group: its events are never this Node's.
        if (event.involvedObject?.apiVersion?.includes('/')) {
          return false;
        }
        const uid = event.involvedObject?.uid;
        return (
          !uid ||
          uid === name ||
          uid === object.metadata.uid ||
          Date.parse(lastOccurrenceOf(event) ?? '') >= createdAt
        );
      });
    }

    return response.items;
  }

  get involvedObjectInstance(): KubeObject | null {
    if (!this.involvedObject) {
      return null;
    }

    const InvolvedObjectClass = getResourceClass(
      this.involvedObject.kind,
      this.involvedObject.apiVersion
    );
    let objInstance: KubeObject | null = null;
    if (!!InvolvedObjectClass) {
      objInstance = new InvolvedObjectClass(
        {
          kind: this.involvedObject.kind,
          metadata: {
            name: this.involvedObject.name,
            namespace: InvolvedObjectClass.isNamespaced
              ? this.involvedObject.namespace ?? this.getNamespace()
              : undefined,
          } as KubeMetadata,
        },
        this.cluster
      );
    }

    return objInstance;
  }
}

export default Event;

/**
 * Fetch events for given clusters
 *
 * Important! Make sure to have the parent component have clusters as a key
 * so that component remounts when clusters change, instead of rerendering
 * with different number of clusters
 */
export function useEventListForClusters(
  clusterNames: string[],
  options: { queryParams?: QueryParameters } = {}
) {
  const queries = Event.useList({
    clusters: clusterNames,
    ...options.queryParams,
  });

  type EventsPerCluster = {
    [cluster: string]: {
      warnings: Event[];
      error?: ApiError | null;
    };
  };

  const result = useMemo(() => {
    const res: EventsPerCluster = {};

    queries.errors?.forEach(error => {
      if (error.cluster) {
        res[error.cluster] ??= { warnings: [] };
        res[error.cluster].error = error;
      }
    });

    Object.entries(queries.clusterResults ?? {}).forEach(([cluster, result]) => {
      if (!res[cluster]) {
        res[cluster] = { warnings: [] };
      }

      res[cluster].warnings = result.items ?? [];
    });

    return res;
  }, [queries.clusterResults, queries.errors]);

  return result;
}

/**
 * Fetch warning events for given clusters
 * Amount is limited to {@link Event.maxLimit}
 *
 * Important! Make sure to have the parent component have clusters as a key
 * so that component remounts when clusters change, instead of rerendering
 * with different number of clusters
 */
export function useEventWarningList(
  clusters: string[],
  options?: { queryParams?: QueryParameters }
) {
  const queryParameters = Object.assign(
    {
      limit: Event.maxLimit,
      fieldSelector: 'type!=Normal',
    },
    options?.queryParams ?? {}
  );

  const warningsList = useEventListForClusters(clusters, { queryParams: queryParameters });

  return warningsList;
}
