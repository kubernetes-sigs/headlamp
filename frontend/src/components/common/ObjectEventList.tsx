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

import { useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import Event from '../../lib/k8s/event';
import { KubeObject } from '../../lib/k8s/KubeObject';
import { localeDate, timeAgo } from '../../lib/util';
import { HeadlampEventType, useEventCallback } from '../../redux/headlampEventSlice';
import EventsLifetimeInfo from '../common/EventsLifetimeInfo';
import { HoverInfoLabel } from '../common/Label';
import SectionBox from '../common/SectionBox';
import SimpleTable from '../common/SimpleTable';
import ShowHideLabel from './ShowHideLabel';

export interface ObjectEventListProps {
  object: KubeObject;
  events?: Event[];
}

function getObjectEventsKey(object: KubeObject | null) {
  if (!object) {
    return '';
  }

  return [
    object.cluster,
    object.kind,
    object.metadata.namespace,
    object.metadata.name,
    object.metadata.uid,
  ]
    .filter(Boolean)
    .join('/');
}

const NO_EVENTS: Event[] = [];

/**
 * Lists the events of an object and keeps them up to date while mounted.
 *
 * @param object - The object whose events to list, or null to list none.
 * @returns The object's events, or an empty list while loading or on errors.
 */
export function useObjectEvents(object: KubeObject | null) {
  const objectKey = getObjectEventsKey(object);
  const { requests, fieldSelector } = useMemo(() => {
    if (!object) {
      return { requests: [], fieldSelector: undefined };
    }

    const query = Event.objectEventsQuery(object);
    return {
      requests: [
        {
          cluster: object.cluster,
          namespaces: query.namespace ? [query.namespace] : undefined,
        },
      ],
      fieldSelector: query.fieldSelector,
    };
    // Use stable Kubernetes identity fields because callers can recreate wrappers each render.
    // Without an object, list nothing rather than falling back to the selected clusters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [objectKey]);

  const { items, error, loadMore, dataUpdatedAt } = Event.useList({
    requests,
    fieldSelector,
    limit: Event.maxLimit,
  });

  // A list with more pages is not watched, so load the remaining pages to keep the events live.
  // loadMore keeps its identity across pages, so each loaded page (even an empty one) triggers
  // the next through dataUpdatedAt. Stop on an error instead of retrying it on every render.
  useEffect(() => {
    if (loadMore && !error) {
      void loadMore();
    }
  }, [loadMore, error, dataUpdatedAt]);

  useEffect(() => {
    if (error) {
      console.error('Failed to fetch events for object:', objectKey, error);
    }
  }, [error, objectKey]);

  return items ?? NO_EVENTS;
}

export default function ObjectEventList(props: ObjectEventListProps) {
  const fetchedEvents = useObjectEvents(props.events === undefined ? props.object : null);
  const events = props.events ?? fetchedEvents;
  const dispatchEventList = useEventCallback(HeadlampEventType.OBJECT_EVENTS);
  // Stable identity so a changed object re-dispatches even when events stays
  // referentially equal (e.g. an empty array reused across objects).
  const objectKey = getObjectEventsKey(props.object);

  useEffect(() => {
    if (events) {
      dispatchEventList(events, props.object);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [events, objectKey]);

  const { t } = useTranslation(['translation', 'glossary']);

  return (
    <SectionBox
      title={t('glossary|Events')}
      headerProps={{
        noPadding: false,
        headerStyle: 'subsection',
        titleSideActions: [<EventsLifetimeInfo key="event-lifetime-info" />],
      }}
    >
      <SimpleTable
        columns={[
          {
            label: t('Type'),
            getter: item => {
              return item.type;
            },
          },
          {
            label: t('Reason'),
            getter: item => {
              return item.reason;
            },
          },
          {
            label: t('From'),
            getter: item => {
              return item.source.component;
            },
          },
          {
            label: t('Message'),
            getter: item => {
              return (
                item && (
                  <ShowHideLabel labelId={item?.metadata?.uid || ''}>
                    {item.message || ''}
                  </ShowHideLabel>
                )
              );
            },
          },
          {
            label: t('Age'),
            getter: item => {
              const eventDate = timeAgo(item.lastOccurrence, { format: 'mini' });
              let label: string;
              if (item.count > 1) {
                label = t('{{ eventDate }} ({{ count }} times since {{ firstEventDate }})', {
                  eventDate,
                  count: item.count,
                  firstEventDate: timeAgo(item.firstOccurrence),
                });
              } else {
                label = eventDate;
              }

              return (
                <HoverInfoLabel
                  label={label}
                  hoverInfo={localeDate(item.lastOccurrence)}
                  icon="mdi:calendar"
                  labelProps={{ sx: { whiteSpace: 'normal', overflowWrap: 'anywhere' } }}
                />
              );
            },
            sort: (item: Event) => -new Date(item.lastOccurrence).getTime(),
          },
        ]}
        data={events}
      />
    </SectionBox>
  );
}
