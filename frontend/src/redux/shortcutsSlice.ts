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

import type { PayloadAction } from '@reduxjs/toolkit';
import { createSlice } from '@reduxjs/toolkit';

/**
 * Represents a keyboard shortcut configuration
 */
export interface ShortcutConfig {
  /** The unique identifier for the shortcut */
  id: string;
  /** The translation key for the human-readable name of the shortcut */
  labelKey: string;
  /** The translation key for the description of what the shortcut does */
  descriptionKey: string;
  /** The current key combination assigned to the shortcut */
  key: string;
  /** The default key combination for the shortcut */
  defaultKey: string;
  /** The category the shortcut belongs to */
  category: 'navigation' | 'search' | 'general';
}

/**
 * All available shortcuts with their default configurations
 */
// t('Global Search')
// t('Open the global search dialog')
// t('Cluster Chooser')
// t('Open the cluster chooser popup')
// t('Toggle Table Filters')
// t('Toggle column filters in tables')
// t('Log Viewer Search')
// t('Toggle search in log viewer')
// t('Go to Pods')
// t('Navigate to the Pods list')
// t('Go to Deployments')
// t('Navigate to the Deployments list')
export const DEFAULT_SHORTCUTS: Record<string, ShortcutConfig> = {
  GLOBAL_SEARCH: {
    id: 'GLOBAL_SEARCH',
    labelKey: 'Global Search',
    descriptionKey: 'Open the global search dialog',
    key: '/',
    defaultKey: '/',
    category: 'search',
  },
  CLUSTER_CHOOSER: {
    id: 'CLUSTER_CHOOSER',
    labelKey: 'Cluster Chooser',
    descriptionKey: 'Open the cluster chooser popup',
    key: 'ctrl+shift+l',
    defaultKey: 'ctrl+shift+l',
    category: 'navigation',
  },
  TABLE_COLUMN_FILTERS: {
    id: 'TABLE_COLUMN_FILTERS',
    labelKey: 'Toggle Table Filters',
    descriptionKey: 'Toggle column filters in tables',
    key: 'alt+shift+t',
    defaultKey: 'alt+shift+t',
    category: 'general',
  },
  LOG_VIEWER_SEARCH: {
    id: 'LOG_VIEWER_SEARCH',
    labelKey: 'Log Viewer Search',
    descriptionKey: 'Toggle search in log viewer',
    key: 'ctrl+shift+f',
    defaultKey: 'ctrl+shift+f',
    category: 'search',
  },
  NAVIGATE_TO_PODS: {
    id: 'NAVIGATE_TO_PODS',
    labelKey: 'Go to Pods',
    descriptionKey: 'Navigate to the Pods list',
    key: 'alt+shift+p',
    defaultKey: 'alt+shift+p',
    category: 'navigation',
  },
  NAVIGATE_TO_DEPLOYMENTS: {
    id: 'NAVIGATE_TO_DEPLOYMENTS',
    labelKey: 'Go to Deployments',
    descriptionKey: 'Navigate to the Deployments list',
    key: 'alt+shift+d',
    defaultKey: 'alt+shift+d',
    category: 'navigation',
  },
};

export interface ShortcutsState {
  shortcuts: Record<string, ShortcutConfig>;
  isShortcutsDialogOpen: boolean;
}

const SHORTCUTS_STORAGE_KEY = 'keyboardShortcuts';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function persistShortcuts(shortcuts: Record<string, ShortcutConfig>): void {
  const toStore: Record<string, { key: string }> = {};
  for (const shortcutId of Object.keys(shortcuts)) {
    toStore[shortcutId] = { key: shortcuts[shortcutId].key };
  }
  try {
    localStorage.setItem(SHORTCUTS_STORAGE_KEY, JSON.stringify(toStore));
  } catch (e) {
    console.warn('Failed to save keyboard shortcuts to localStorage:', e);
  }
}

function loadStoredShortcuts(): Record<string, ShortcutConfig> {
  try {
    const stored = localStorage.getItem(SHORTCUTS_STORAGE_KEY);
    if (!stored) {
      return { ...DEFAULT_SHORTCUTS };
    }

    const parsed: unknown = JSON.parse(stored);
    if (!isPlainObject(parsed)) {
      return { ...DEFAULT_SHORTCUTS };
    }

    const merged = { ...DEFAULT_SHORTCUTS };
    for (const id of Object.keys(parsed)) {
      if (!Object.prototype.hasOwnProperty.call(DEFAULT_SHORTCUTS, id)) {
        continue;
      }

      const entry = parsed[id];
      if (!isPlainObject(entry) || typeof entry.key !== 'string' || !entry.key.trim()) {
        continue;
      }

      merged[id] = { ...merged[id], key: entry.key };
    }
    return merged;
  } catch (e) {
    console.error('Failed to load keyboard shortcuts from localStorage:', e);
  }
  return { ...DEFAULT_SHORTCUTS };
}

const initialState: ShortcutsState = {
  shortcuts: loadStoredShortcuts(),
  isShortcutsDialogOpen: false,
};

export const shortcutsSlice = createSlice({
  name: 'shortcuts',
  initialState,
  reducers: {
    setShortcut(state, action: PayloadAction<{ id: string; key: string }>) {
      const { id, key } = action.payload;
      if (Object.prototype.hasOwnProperty.call(state.shortcuts, id)) {
        state.shortcuts[id] = { ...state.shortcuts[id], key };
        persistShortcuts(state.shortcuts);
      }
    },
    resetShortcut(state, action: PayloadAction<string>) {
      const id = action.payload;
      if (Object.prototype.hasOwnProperty.call(state.shortcuts, id)) {
        state.shortcuts[id] = {
          ...state.shortcuts[id],
          key: state.shortcuts[id].defaultKey,
        };
        persistShortcuts(state.shortcuts);
      }
    },
    resetAllShortcuts(state) {
      state.shortcuts = { ...DEFAULT_SHORTCUTS };
      try {
        localStorage.removeItem(SHORTCUTS_STORAGE_KEY);
      } catch (e) {
        console.warn('Failed to remove keyboard shortcuts from localStorage:', e);
      }
    },
    setShortcutsDialogOpen(state, action: PayloadAction<boolean>) {
      state.isShortcutsDialogOpen = action.payload;
    },
  },
});

export const { setShortcut, resetShortcut, resetAllShortcuts, setShortcutsDialogOpen } =
  shortcutsSlice.actions;

export default shortcutsSlice.reducer;
