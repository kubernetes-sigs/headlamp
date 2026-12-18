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

import { configureStore } from '@reduxjs/toolkit';
import { act, renderHook } from '@testing-library/react';
import { recordHeadlampEvents, TestContext } from '../test';
import eventCallbackReducer, {
  addEventCallback,
  eventAction,
  HeadlampEventType,
  useEventCallback,
} from './headlampEventSlice';
import { listenerMiddleware } from './headlampEventSlice';

function getStore() {
  return configureStore({
    reducer: {
      eventCallbackReducer,
    },
    middleware: getDefaultMiddleware =>
      getDefaultMiddleware({
        serializableCheck: false,
      }).prepend(listenerMiddleware.middleware),
  });
}

describe('eventsSlice', () => {
  let store = getStore();

  beforeEach(() => {
    store = getStore();
  });

  describe('addEventCallback', () => {
    it('should add a new event callback', () => {
      const eventCallback = () => {};
      store.dispatch(addEventCallback(eventCallback));

      const storedCb = store.getState().eventCallbackReducer.trackerFuncs[0];
      expect(storedCb).toEqual(eventCallback);
    });

    it('should run event callback', () => {
      const eventCallback = vi.fn(async () => {});
      store.dispatch(addEventCallback(eventCallback));

      store.dispatch(
        eventAction({
          type: 'test',
          data: {},
        })
      );

      expect(eventCallback).toHaveBeenCalled();
    });

    it('should run multiple event callbacks sequentially', () => {
      const callbackResponses: number[] = [];
      const eventCallback = vi.fn(async () => {
        callbackResponses.push(0);
      });
      store.dispatch(addEventCallback(eventCallback));

      const eventCallback1 = vi.fn(async () => {
        callbackResponses.push(1);
      });
      store.dispatch(addEventCallback(eventCallback1));

      store.dispatch(
        eventAction({
          type: 'test',
          data: {},
        })
      );

      expect(callbackResponses).toEqual([0, 1]);
    });
  });

  describe('useEventCallback', () => {
    it('keeps the same callback across renders and dispatches list view events', () => {
      const events = recordHeadlampEvents();
      const { result, rerender } = renderHook(() => useEventCallback(HeadlampEventType.LIST_VIEW), {
        wrapper: TestContext,
      });

      const firstCallback = result.current;
      rerender();

      expect(result.current).toBe(firstCallback);

      act(() => {
        result.current({ resources: [], resourceKind: 'Pod' });
      });
      expect(events).toContainEqual({
        type: HeadlampEventType.LIST_VIEW,
        data: { resources: [], resourceKind: 'Pod' },
      });
    });

    it('keeps the same untyped callback across renders', () => {
      const events = recordHeadlampEvents();
      const { result, rerender } = renderHook(() => useEventCallback(), {
        wrapper: TestContext,
      });

      const firstCallback = result.current;
      rerender();

      expect(result.current).toBe(firstCallback);

      act(() => {
        result.current({ type: 'custom-event', data: { id: 1 } });
      });
      expect(events).toContainEqual({ type: 'custom-event', data: { id: 1 } });
    });
  });
});
