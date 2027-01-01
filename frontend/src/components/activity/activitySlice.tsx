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

import { createSlice, PayloadAction } from '@reduxjs/toolkit';
import type { Activity } from './Activity';

export interface ActivityState {
  /** History of opened activities, list of IDs */
  history: string[];
  /** Map of all open activities, key is the ID */
  activities: Record<string, Activity>;
}

const initialState: ActivityState = {
  history: [],
  activities: {},
};

/**
 * Sets the panel that Back in activity `id` returns to. An ID that is not open (e.g. a
 * temporary panel that was just replaced) or is `id` itself means no Back. A panel
 * further down that chain which pointed back at `id` loses its link, so Back can never
 * loop between panels.
 */
function setPreviousId(state: ActivityState, id: string, previousId: string | undefined) {
  const activity = state.activities[id];
  if (!previousId || previousId === id || !state.activities[previousId]) {
    delete activity.previousId;
    return;
  }
  activity.previousId = previousId;
  const seen = new Set([id]);
  for (let it: Activity | undefined = state.activities[previousId]; it && !seen.has(it.id); ) {
    seen.add(it.id);
    if (it.previousId === id) {
      delete it.previousId;
      break;
    }
    it = it.previousId ? state.activities[it.previousId] : undefined;
  }
}

export const activitySlice = createSlice({
  name: 'activity',
  initialState,
  reducers: {
    launchActivity(state, action: PayloadAction<Activity>) {
      // Add to history
      if (!action.payload.minimized) {
        state.history = state.history.filter(it => it !== action.payload.id);
        state.history.push(action.payload.id);
      }

      // Close other temporary tabs
      Object.values(state.activities).forEach(activity => {
        if (activity.temporary) {
          delete state.activities[activity.id];
          state.history = state.history.filter(it => it !== activity.id);
        }
      });

      if (!state.activities[action.payload.id]) {
        // New activity, add it to the state. Copy it so the caller's object is not changed.
        state.activities[action.payload.id] = { ...action.payload };
      } else {
        // Existing activity, un-minimize it.
        state.activities[action.payload.id].minimized = false;
        // Details drawers: honor the caller's current location so
        // reopening the same resource (e.g. from Global Search after the
        // user changed the drawer-position setting) picks up the new
        // preference. Other activity kinds keep whatever placement the
        // user snapped to via the activity menu.
        if (action.payload.kind === 'details') {
          state.activities[action.payload.id].location = action.payload.location;
        }
      }

      // Back in a panel returns to the panel it was opened from. The launch site passes
      // that panel as previousId, so reopening a panel also refreshes its return target,
      // and one opened from the page gets none.
      setPreviousId(state, action.payload.id, action.payload.previousId);

      // Keep explicit medium windows floating; all other activities retain the existing behavior.
      // Redux reducers can also run in non-browser environments (e.g. during tests).
      const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : undefined;
      if (
        viewportWidth !== undefined &&
        (viewportWidth < 600 ||
          (viewportWidth < 1280 && action.payload.location !== 'window-medium'))
      ) {
        state.activities[action.payload.id] = {
          ...state.activities[action.payload.id],
          location: 'full',
        };
      }

      // Dispatch resize event so the content adjusts
      // 200ms delay for animations
      setTimeout(() => {
        globalThis.window?.dispatchEvent?.(new Event('resize'));
      }, 200);
    },
    close(state, action: PayloadAction<string>) {
      // Remove the activity from history
      state.history = state.history.filter(it => it !== action.payload);
      // Remove from state
      delete state.activities[action.payload];
      // Forget it as a previous panel, so a later activity with the same ID is not one.
      Object.values(state.activities).forEach(activity => {
        if (activity.previousId === action.payload) {
          delete activity.previousId;
        }
      });
    },
    update(state, action: PayloadAction<Partial<Activity> & { id: string }>) {
      // Ignore updates for activities that no longer exist — e.g. a content
      // component clearing state on unmount after its activity was already
      // closed. Spreading onto a missing entry would recreate a ghost
      // activity with no content or location.
      if (!state.activities[action.payload.id]) {
        return;
      }

      // Bump this activity in history
      if (!action.payload.minimized) {
        state.history = state.history.filter(it => it !== action.payload.id);
        state.history.push(action.payload.id);
      }

      // Remove from history if it's minimized
      if (action.payload.minimized) {
        state.history = state.history.filter(it => it !== action.payload.id);
      }

      // Update the state
      state.activities[action.payload.id] = {
        ...state.activities[action.payload.id],
        ...action.payload,
      };

      // Dispatch resize event so the content adjusts
      // 200ms delay for animations
      setTimeout(() => {
        globalThis.window?.dispatchEvent?.(new Event('resize'));
      }, 200);
    },
    reset() {
      return initialState;
    },
  },
});

export const activityReducer = activitySlice.reducer;
