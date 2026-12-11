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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('i18next', () => ({
  default: {
    t: (key: string) => key,
  },
}));

import reducer, {
  DEFAULT_SHORTCUTS,
  resetAllShortcuts,
  resetShortcut,
  setShortcut,
  setShortcutsDialogOpen,
  ShortcutsState,
} from './shortcutsSlice';

describe('shortcutsSlice', () => {
  const initialState: ShortcutsState = {
    shortcuts: { ...DEFAULT_SHORTCUTS },
    isShortcutsDialogOpen: false,
  };

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  describe('setShortcut', () => {
    it('should update a shortcut key', () => {
      const newState = reducer(initialState, setShortcut({ id: 'GLOBAL_SEARCH', key: 'ctrl+k' }));

      expect(newState.shortcuts.GLOBAL_SEARCH.key).toBe('ctrl+k');
    });

    it('should not update non-existent shortcut', () => {
      const newState = reducer(initialState, setShortcut({ id: 'NON_EXISTENT', key: 'ctrl+x' }));

      expect(newState.shortcuts['NON_EXISTENT']).toBeUndefined();
    });
  });

  describe('resetShortcut', () => {
    it('should reset a shortcut to its default key', () => {
      let state = reducer(initialState, setShortcut({ id: 'GLOBAL_SEARCH', key: 'ctrl+k' }));
      expect(state.shortcuts.GLOBAL_SEARCH.key).toBe('ctrl+k');

      state = reducer(state, resetShortcut('GLOBAL_SEARCH'));
      expect(state.shortcuts.GLOBAL_SEARCH.key).toBe('/');
    });

    it('should not throw for non-existent shortcut', () => {
      const state = reducer(initialState, resetShortcut('NON_EXISTENT'));
      expect(state).toBeDefined();
    });
  });

  describe('resetAllShortcuts', () => {
    it('should reset all shortcuts to defaults', () => {
      let state = reducer(initialState, setShortcut({ id: 'GLOBAL_SEARCH', key: 'ctrl+k' }));
      state = reducer(state, setShortcut({ id: 'CLUSTER_CHOOSER', key: 'ctrl+shift+c' }));

      expect(state.shortcuts.GLOBAL_SEARCH.key).toBe('ctrl+k');
      expect(state.shortcuts.CLUSTER_CHOOSER.key).toBe('ctrl+shift+c');

      state = reducer(state, resetAllShortcuts());

      expect(state.shortcuts.GLOBAL_SEARCH.key).toBe('/');
      expect(state.shortcuts.CLUSTER_CHOOSER.key).toBe('ctrl+shift+l');
    });
  });

  describe('setShortcutsDialogOpen', () => {
    it('should open the dialog', () => {
      const newState = reducer(initialState, setShortcutsDialogOpen(true));
      expect(newState.isShortcutsDialogOpen).toBe(true);
    });

    it('should close the dialog', () => {
      const openState = { ...initialState, isShortcutsDialogOpen: true };
      const newState = reducer(openState, setShortcutsDialogOpen(false));
      expect(newState.isShortcutsDialogOpen).toBe(false);
    });
  });

  describe('default shortcuts', () => {
    it('should have GLOBAL_SEARCH shortcut with correct defaults', () => {
      expect(DEFAULT_SHORTCUTS.GLOBAL_SEARCH).toBeDefined();
      expect(DEFAULT_SHORTCUTS.GLOBAL_SEARCH.key).toBe('/');
      expect(DEFAULT_SHORTCUTS.GLOBAL_SEARCH.defaultKey).toBe('/');
      expect(DEFAULT_SHORTCUTS.GLOBAL_SEARCH.category).toBe('search');
      expect(DEFAULT_SHORTCUTS.GLOBAL_SEARCH.labelKey).toBe('Global Search');
    });

    it('should have CLUSTER_CHOOSER shortcut with correct defaults', () => {
      expect(DEFAULT_SHORTCUTS.CLUSTER_CHOOSER).toBeDefined();
      expect(DEFAULT_SHORTCUTS.CLUSTER_CHOOSER.key).toBe('ctrl+shift+l');
      expect(DEFAULT_SHORTCUTS.CLUSTER_CHOOSER.category).toBe('navigation');
    });

    it('should have TABLE_COLUMN_FILTERS shortcut with correct defaults', () => {
      expect(DEFAULT_SHORTCUTS.TABLE_COLUMN_FILTERS).toBeDefined();
      expect(DEFAULT_SHORTCUTS.TABLE_COLUMN_FILTERS.key).toBe('alt+shift+t');
      expect(DEFAULT_SHORTCUTS.TABLE_COLUMN_FILTERS.category).toBe('general');
    });

    it('should have LOG_VIEWER_SEARCH shortcut with correct defaults', () => {
      expect(DEFAULT_SHORTCUTS.LOG_VIEWER_SEARCH).toBeDefined();
      expect(DEFAULT_SHORTCUTS.LOG_VIEWER_SEARCH.key).toBe('ctrl+shift+f');
      expect(DEFAULT_SHORTCUTS.LOG_VIEWER_SEARCH.category).toBe('search');
    });

    it('should have all shortcuts with required properties', () => {
      Object.values(DEFAULT_SHORTCUTS).forEach(shortcut => {
        expect(shortcut.id).toBeDefined();
        expect(shortcut.labelKey).toBeDefined();
        expect(shortcut.descriptionKey).toBeDefined();
        expect(shortcut.key).toBeDefined();
        expect(shortcut.defaultKey).toBeDefined();
        expect(shortcut.category).toBeDefined();
      });
    });

    it('has unique keys across shortcuts', () => {
      const keys = Object.values(DEFAULT_SHORTCUTS).map(shortcut => shortcut.key.toLowerCase());
      expect(new Set(keys).size).toBe(keys.length);
    });
  });

  describe('stored shortcuts loading and persistence guards', () => {
    it.each(['null', '[]', '"invalid"', '42', '{bad-json'])(
      'falls back to default shortcuts when localStorage contains %s',
      async rawValue => {
        localStorage.setItem('keyboardShortcuts', rawValue);
        vi.resetModules();
        const mod = await import('./shortcutsSlice');
        const state = mod.default(undefined, { type: '@@INIT' });

        expect(state.shortcuts).toEqual(mod.DEFAULT_SHORTCUTS);
      }
    );

    it('ignores prototype keys and malformed entries while preserving valid stored overrides', async () => {
      localStorage.setItem(
        'keyboardShortcuts',
        JSON.stringify({
          toString: { key: 'ctrl+t' },
          constructor: { key: 'ctrl+c' },
          GLOBAL_SEARCH: null,
          TABLE_COLUMN_FILTERS: { key: 123 },
          LOG_VIEWER_SEARCH: { key: '   ' },
          CLUSTER_CHOOSER: { key: 'ctrl+b' },
        })
      );

      vi.resetModules();
      const mod = await import('./shortcutsSlice');
      const state = mod.default(undefined, { type: '@@INIT' });

      expect(Object.prototype.hasOwnProperty.call(state.shortcuts, 'toString')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(state.shortcuts, 'constructor')).toBe(false);
      expect(state.shortcuts.GLOBAL_SEARCH.key).toBe(mod.DEFAULT_SHORTCUTS.GLOBAL_SEARCH.key);
      expect(state.shortcuts.TABLE_COLUMN_FILTERS.key).toBe(
        mod.DEFAULT_SHORTCUTS.TABLE_COLUMN_FILTERS.key
      );
      expect(state.shortcuts.LOG_VIEWER_SEARCH.key).toBe(
        mod.DEFAULT_SHORTCUTS.LOG_VIEWER_SEARCH.key
      );
      expect(state.shortcuts.CLUSTER_CHOOSER.key).toBe('ctrl+b');
    });

    it('ignores prototype shortcut IDs in setShortcut and resetShortcut', () => {
      const afterSet = reducer(initialState, setShortcut({ id: 'toString', key: 'ctrl+t' }));
      expect(Object.prototype.hasOwnProperty.call(afterSet.shortcuts, 'toString')).toBe(false);

      const afterReset = reducer(afterSet, resetShortcut('constructor'));
      expect(Object.prototype.hasOwnProperty.call(afterReset.shortcuts, 'constructor')).toBe(false);
    });

    it('falls back to default shortcuts when localStorage.getItem throws', async () => {
      const getItemSpy = vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
        throw new Error('SecurityError');
      });

      vi.resetModules();
      const mod = await import('./shortcutsSlice');
      const state = mod.default(undefined, { type: '@@INIT' });

      expect(getItemSpy).toHaveBeenCalledWith('keyboardShortcuts');
      expect(state.shortcuts).toEqual(mod.DEFAULT_SHORTCUTS);
    });

    it('does not throw when localStorage.setItem or removeItem fails', () => {
      const setItemSpy = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
        throw new Error('QuotaExceededError');
      });
      const removeItemSpy = vi.spyOn(localStorage, 'removeItem').mockImplementation(() => {
        throw new Error('SecurityError');
      });

      let state = reducer(initialState, setShortcut({ id: 'GLOBAL_SEARCH', key: 'ctrl+k' }));
      expect(state.shortcuts.GLOBAL_SEARCH.key).toBe('ctrl+k');
      expect(setItemSpy).toHaveBeenCalledTimes(1);

      state = reducer(state, resetShortcut('GLOBAL_SEARCH'));
      expect(state.shortcuts.GLOBAL_SEARCH.key).toBe('/');
      expect(setItemSpy).toHaveBeenCalledTimes(2);

      state = reducer(state, resetAllShortcuts());
      expect(state.shortcuts).toEqual(DEFAULT_SHORTCUTS);
      expect(removeItemSpy).toHaveBeenCalledTimes(1);
    });
  });
});
