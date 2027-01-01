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

import '../../../i18n/config';
import { DiffEditor, Editor, Monaco } from '@monaco-editor/react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import FormControlLabel from '@mui/material/FormControlLabel';
import FormGroup from '@mui/material/FormGroup';
import Grid from '@mui/material/Grid';
import Switch from '@mui/material/Switch';
import Typography from '@mui/material/Typography';
import * as yaml from 'js-yaml';
import _ from 'lodash';
import type { editor } from 'monaco-editor';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { useDispatch } from 'react-redux';
import { getCluster } from '../../../lib/cluster';
import { apply, ApplyOptions } from '../../../lib/k8s/api/v1/apply';
import { KubeObjectInterface } from '../../../lib/k8s/KubeObject';
import { useId } from '../../../lib/util';
import { clusterAction } from '../../../redux/clusterActionSlice';
import {
  EventStatus,
  HeadlampEventType,
  useEventCallback,
} from '../../../redux/headlampEventSlice';
import { AppDispatch } from '../../../redux/stores/store';
import { Activity, useActivity } from '../../activity/Activity';
import { useCurrentAppTheme } from '../../App/themeSlice';
import { useLocalStorageState } from '../../globalSearch/useLocalStorageState';
import ConfirmButton from '../ConfirmButton';
import { ConfirmDialog, Dialog, DialogProps } from '../Dialog';
import Loader from '../Loader';
import Tabs from '../Tabs';
import { validateAgainstCRDSchema } from './crdSchemaValidation';
import DocsViewer from './DocsViewer';
import SimpleEditor from './SimpleEditor';
import { UploadDialog } from './UploadDialog';

type KubeObjectIsh = Partial<KubeObjectInterface>;

export interface EditorDialogProps extends DialogProps {
  /** The object(s) to edit, or null to make the dialog be in "loading mode". Pass it an empty object if no contents are to be shown when the dialog is first open. */
  item: KubeObjectIsh | object | object[] | string | null;
  /** Called when the dialog is closed. */
  onClose: () => void;
  /** Called by a component for when the user clicks the save button. When set to "default", internal save logic is applied. */
  onSave?: ((...args: any[]) => void) | 'default' | null;
  /** Called when the editor's contents change. */
  onEditorChanged?: ((newValue: string) => void) | null;
  /** The function to open the dialog. */
  setOpen?: (open: boolean) => void;
  allowToHideManagedFields?: boolean;
  /** The label to use for the save button. */
  saveLabel?: string;
  /** The error message to display. */
  errorMessage?: string;
  /** The dialog title. */
  title?: string;
  /** Extra optional actions. */
  actions?: React.ReactNode[];
  /** Extra buttons rendered in the right-side toolbar next to the editor toggles. */
  toolbarActions?: React.ReactNode[];
  /** Content to render in a "Form" tab between Editor and Documentation. */
  formContent?: React.ReactNode;
  /** Don't render the editor in the dialog */
  noDialog?: boolean;
  /** When true, changes to `item` update the editor code but do not reset the
   *  original-code baseline, so the Save button treats the new content as a
   *  user edit. Useful when a form pushes updated YAML into the editor. */
  treatItemChangesAsEdits?: boolean;
  /** Override the target cluster for apply operations. When set, this takes
   *  priority over `item.cluster` and the URL-derived cluster. */
  cluster?: string;
  /** When true, the Apply button is disabled due to form validation errors. */
  formInvalid?: boolean;
  /** Called when the user accepts/discards an external-modification conflict via
   *  "Undo Changes", with the server object the editor is rebased onto. Callers that
   *  compute their own save-time JSON Patch (rather than relying on `onSave`'s object
   *  wholesale) should use this to rebase their patch baseline in lockstep — otherwise
   *  a patch computed against the pre-conflict baseline can replay the external change. */
  onBaselineAccepted?: (item: KubeObjectInterface) => void;
}

export default function EditorDialog(props: EditorDialogProps) {
  const {
    item,
    onClose,
    onSave = 'default',
    onEditorChanged,
    setOpen,
    saveLabel,
    errorMessage,
    allowToHideManagedFields,
    title,
    actions = [],
    toolbarActions,
    formContent,
    treatItemChangesAsEdits,
    cluster,
    formInvalid,
    onBaselineAccepted,
    noDialog,
    ...other
  } = props;
  const editorOptions = {
    selectOnLineNumbers: true,
    readOnly: isReadOnly(),
    automaticLayout: true,
    fixedOverflowWidgets: true,
  };
  const initialCode = typeof item === 'string' ? item : yaml.dump(item || {});
  const originalCodeRef = React.useRef({ code: initialCode, format: item ? 'yaml' : '' });
  const [code, setCode] = React.useState(originalCodeRef.current);
  const codeRef = React.useRef(code);
  const lastCodeCheckHandler = React.useRef(0);
  const previousVersionRef = React.useRef(
    isKubeObjectIsh(item) ? item?.metadata?.resourceVersion || '' : ''
  );
  // The server object `originalCodeRef` was last rebased onto, so Undo can hand the
  // same version to the save-baseline owner (see `onBaselineAccepted`). Only Undo
  // consumes this — plain edits never rebase the save baseline while they're unsaved.
  const pendingBaselineItemRef = React.useRef<KubeObjectInterface | null>(null);
  const [error, setError] = React.useState('');
  const [resourceModifiedWarning, setResourceModifiedWarning] = React.useState(false);
  const [docSpecs, setDocSpecs] = React.useState<
    KubeObjectInterface | KubeObjectInterface[] | null
  >([]);
  const { t } = useTranslation();

  const theme = useCurrentAppTheme();

  const [hideManagedFields, setHideManagedFields] = useLocalStorageState<boolean>(
    'hideManagedFields',
    true
  );
  const [useSimpleEditor, setUseSimpleEditor] = useLocalStorageState<boolean>(
    'useSimpleEditor',
    false
  );
  const [uploadFiles, setUploadFiles] = React.useState(false);
  const [hasOpenedDiffEditor, setHasOpenedDiffEditor] = React.useState(false);
  const [activeTabIndex, setActiveTabIndex] = React.useState(0);
  const [showCloseConfirm, setShowCloseConfirm] = React.useState(false);

  const dispatchCreateEvent = useEventCallback(HeadlampEventType.CREATE_RESOURCE);
  const dispatch: AppDispatch = useDispatch();

  const monacoRef = React.useRef<Monaco | null>(null);
  const editorRef = React.useRef<editor.IStandaloneCodeEditor | null>(null);
  const schemaCheckId = React.useRef(0);
  const itemCluster = (item as KubeObjectIsh)?.cluster;
  const resolveTargetCluster = () => cluster || itemCluster || getCluster() || '';

  function handleEditorDidMount(
    editorInstance: editor.IStandaloneCodeEditor,
    monacoInstance: Monaco
  ) {
    editorRef.current = editorInstance;
    monacoRef.current = monacoInstance;
    runSchemaValidation(editorInstance.getValue?.() ?? '', resolveTargetCluster());
  }

  // Check the YAML against the CRD schema from the cluster and show the result as markers.
  function runSchemaValidation(text: string, clusterName: string) {
    const requestId = ++schemaCheckId.current;
    validateAgainstCRDSchema(text, clusterName).then(problems => {
      const monacoInstance = monacoRef.current;
      const model = editorRef.current?.getModel?.();
      // Ignore results that are stale or arrive after the editor went away.
      if (requestId !== schemaCheckId.current || !monacoInstance || !model) {
        return;
      }
      monacoInstance.editor.setModelMarkers(
        model,
        'headlamp-crd-schema',
        problems.map(problem => ({
          ...problem,
          severity: monacoInstance.MarkerSeverity.Warning,
        }))
      );
    });
  }

  // Re-check the schema whenever the editor text or the target cluster changes. Keying on the
  // text rather than on the change event also covers edits the editor does not report, such
  // as Undo, uploads and item synchronization.
  React.useEffect(() => {
    if (useSimpleEditor) {
      return;
    }
    const checkIdRef = schemaCheckId;
    const handle = window.setTimeout(() => {
      const { error: err } = getObjectsFromCode({
        code: code.code || '',
        format: originalCodeRef.current.format,
      });
      if (err) {
        // Text that does not parse has no meaningful schema problems.
        const model = editorRef.current?.getModel?.();
        if (monacoRef.current && model) {
          monacoRef.current.editor.setModelMarkers(model, 'headlamp-crd-schema', []);
        }
        return;
      }
      runSchemaValidation(code.code || '', resolveTargetCluster());
    }, 500); // ms
    return () => {
      window.clearTimeout(handle);
      // Results of checks started for the previous text or cluster are stale.
      checkIdRef.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code.code, cluster, itemCluster, useSimpleEditor]);

  React.useEffect(() => {
    // Avoid holding onto disposed Monaco instances when switching editors/unmounting.
    if (useSimpleEditor) {
      editorRef.current = null;
      monacoRef.current = null;
    }

    return () => {
      window.clearTimeout(lastCodeCheckHandler.current);
      editorRef.current = null;
      monacoRef.current = null;
    };
  }, [useSimpleEditor]);

  React.useEffect(() => {
    if (useSimpleEditor || error) {
      return;
    }

    const model = editorRef.current?.getModel();
    if (monacoRef.current && model) {
      monacoRef.current.editor.setModelMarkers(model, 'headlamp-yaml-parse', []);
    }
  }, [error, useSimpleEditor]);

  function isKubeObjectIsh(item: any): item is KubeObjectIsh {
    return item && typeof item === 'object' && !Array.isArray(item) && 'metadata' in item;
  }

  // Update the code when the item changes, but only if the code hasn't been touched.
  React.useEffect(() => {
    const clonedItem = _.cloneDeep(item);
    if (!item || Object.keys(item || {}).length === 0) {
      const defaultCode = '# Enter your YAML or JSON here';
      originalCodeRef.current = { code: defaultCode, format: 'yaml' };
      setCode({ code: defaultCode, format: 'yaml' });
      return;
    }

    if (allowToHideManagedFields && hideManagedFields) {
      if (isKubeObjectIsh(clonedItem) && clonedItem.metadata) {
        delete clonedItem.metadata.managedFields;
      }
    }

    // Determine the format (YAML or JSON) and serialize to string
    const format = looksLikeJson(originalCodeRef.current.code) ? 'json' : 'yaml';
    const itemCode = format === 'json' ? JSON.stringify(clonedItem) : yaml.dump(clonedItem);

    // Check for external modification conflict BEFORE any setCode call so that
    // user edits are never silently overwritten when a version conflict is detected.
    if (isKubeObjectIsh(item) && item.metadata) {
      const newVersion = item.metadata!.resourceVersion || '';
      const resourceVersionsDiffer = (previousVersionRef.current || '') !== newVersion;
      // We use the codeRef in this effect instead of the code, because we need to access
      // the current state of the code but we don't want to trigger a re-render here.
      const userHasEdits = codeRef.current.code !== originalCodeRef.current.code;

      if (resourceVersionsDiffer && userHasEdits && !treatItemChangesAsEdits && onSave !== null) {
        // Resource was externally modified (server-side) while the user has unsaved edits —
        // warn them and return early to preserve their work. Skipped when treatItemChangesAsEdits
        // is true because in that mode item changes come from the user's own form, not the server.
        // Update the baseline so "Undo Changes" restores to the latest server
        // version rather than the stale version the editor was opened with.
        originalCodeRef.current = { code: itemCode, format };
        pendingBaselineItemRef.current = clonedItem as KubeObjectInterface;
        if (newVersion !== '') {
          previousVersionRef.current = newVersion;
        }
        // The server's change may coincidentally match what the user already has in the
        // editor (e.g. once rebased onto the baseline above) — only warn and preserve the
        // early return when there is still a real difference from the latest version.
        if (codeRef.current.code !== itemCode) {
          setResourceModifiedWarning(true);
          return;
        }
      }
      // Conflict condition is no longer met — clear any stale warning.
      setResourceModifiedWarning(false);
    } else {
      // A non-Kubernetes item (or one without metadata) can never be in a version
      // conflict, so make sure a warning left over from a previous item doesn't stay
      // stuck on screen.
      setResourceModifiedWarning(false);
    }

    // Update the code if the item representation has changed.
    // When treatItemChangesAsEdits is true, originalCodeRef is intentionally
    // not updated, so compare against the current editor content instead —
    // otherwise reverting a field to its original value would leave stale
    // text in the editor.
    const referenceCode = treatItemChangesAsEdits
      ? codeRef.current.code
      : originalCodeRef.current.code;
    let didSetCode = false;
    if (itemCode !== referenceCode) {
      if (!treatItemChangesAsEdits) {
        originalCodeRef.current = { code: itemCode, format };
      }
      setCode({ code: itemCode, format });
      // Drop stale apply errors so a failed apply doesn't leave Apply disabled after the user edits.
      setError('');
      didSetCode = true;
    }

    // Additional handling for Kubernetes objects (no conflict — track version and sync)
    if (isKubeObjectIsh(item) && item.metadata) {
      const newVersion = item.metadata!.resourceVersion || '';
      const resourceVersionsDiffer = (previousVersionRef.current || '') !== newVersion;
      const userHasEdits = codeRef.current.code !== originalCodeRef.current.code;

      if (resourceVersionsDiffer || !userHasEdits) {
        // Prevent updating to the same code, which would lead to an infinite loop.
        // Skip if the first block already called setCode with the same itemCode.
        if (!didSetCode && codeRef.current.code !== itemCode) {
          setCode({ code: itemCode, format: originalCodeRef.current.format });
          setError('');
        }

        if (resourceVersionsDiffer && newVersion !== '') {
          previousVersionRef.current = newVersion;
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item, hideManagedFields]);

  React.useEffect(() => {
    codeRef.current = code;
  }, [code]);

  function isReadOnly() {
    return onSave === null;
  }

  function looksLikeJson(code: string) {
    const trimmedCode = code.trimStart();
    const firstChar = !!trimmedCode ? trimmedCode[0] : '';
    if (['{', '['].includes(firstChar)) {
      return true;
    }
    return false;
  }

  function onChange(value: string | undefined): void {
    // Clear any ongoing attempts to check the code.
    window.clearTimeout(lastCodeCheckHandler.current);

    // Only check the code for errors after the user has stopped typing for a moment.
    lastCodeCheckHandler.current = window.setTimeout(() => {
      const { error: err, format } = getObjectsFromCode({
        code: value || '',
        format: originalCodeRef.current.format,
      });

      const willUpdateCode = code.format !== format;
      const willUpdateError = error !== (err?.message || '');

      // Nothing will change, so there's no re-render and nothing to restore.
      if (!willUpdateCode && !willUpdateError) {
        return;
      }

      // The state updates below re-render the editor and reset its scroll
      // position. Save it here and restore it once the re-render settles, so
      // the user doesn't lose their place.
      const editor = editorRef.current;
      const scrollTop = editor?.getScrollTop();
      const position = editor?.getPosition();

      if (willUpdateCode) {
        setCode(currentCode => ({ code: currentCode.code || '', format }));
      }

      if (willUpdateError) {
        setError(err?.message || '');
      }

      if (!useSimpleEditor && monacoRef.current && editorRef.current) {
        const model = editorRef.current.getModel?.();
        if (model) {
          const mark = (err as any)?.mark;
          const reason = (err as any)?.reason;

          if (mark && typeof mark.line === 'number' && typeof mark.column === 'number') {
            const lineNumber = mark.line + 1;
            const lineCount =
              typeof model.getLineCount === 'function' ? model.getLineCount() : lineNumber;
            const safeLineNumber = Math.min(Math.max(lineNumber, 1), lineCount);
            const maxColumn =
              typeof model.getLineMaxColumn === 'function'
                ? model.getLineMaxColumn(safeLineNumber)
                : mark.column + 2;
            const safeMaxColumn = Math.max(maxColumn, 1);
            const startColumn = Math.min(
              Math.max(mark.column + 1, 1),
              Math.max(safeMaxColumn - 1, 1)
            );
            const endColumn = Math.min(startColumn + 1, safeMaxColumn);

            monacoRef.current.editor.setModelMarkers(model, 'headlamp-yaml-parse', [
              {
                startLineNumber: safeLineNumber,
                startColumn,
                endLineNumber: safeLineNumber,
                endColumn,
                message: reason || err?.message || t('Invalid YAML'),
                severity: monacoRef.current.MarkerSeverity.Error,
              },
            ]);
          } else {
            monacoRef.current.editor.setModelMarkers(model, 'headlamp-yaml-parse', []);
          }
        }
      }

      if (editor && scrollTop !== undefined) {
        requestAnimationFrame(() => {
          // The editor may have been unmounted (e.g. switched to the simple
          // editor) or replaced between capture and this frame.
          if (editorRef.current !== editor) {
            return;
          }
          editor.setScrollTop(scrollTop);
          if (position) {
            editor.setPosition(position);
          }
        });
      }
    }, 500); // ms

    setCode(currentCode => ({ code: value as string, format: currentCode.format }));

    if (onEditorChanged) {
      onEditorChanged(value as string);
    }
  }

  function getObjectsFromCode(codeInfo: typeof originalCodeRef.current): {
    obj: KubeObjectInterface[] | null;
    format: string;
    error: Error | null;
  } {
    const { code, format } = codeInfo;
    const res: { obj: KubeObjectInterface[] | null; format: string; error: Error | null } = {
      obj: null,
      format,
      error: null,
    };

    if (!format || (!res.obj && looksLikeJson(code))) {
      res.format = 'json';
      try {
        let helperArr = [];
        const parsedCode = JSON.parse(code);
        if (!Array.isArray(parsedCode)) {
          helperArr.push(parsedCode);
        } else {
          helperArr = parsedCode;
        }
        res.obj = helperArr;
        return res;
      } catch (e) {
        res.error = new Error((e as Error).message || t('Invalid JSON'));
      }
    }

    if (!res.obj) {
      res.format = 'yaml';
      try {
        res.obj = yaml.loadAll(code) as KubeObjectInterface[];
        res.obj = res.obj.filter(obj => !!obj);
        return res;
      } catch (e: any) {
        const err = new Error((e as Error).message || t('Invalid YAML')) as any;
        if (e instanceof yaml.YAMLException && e.mark) {
          err.mark = e.mark;
          err.reason = e.reason;
        }
        res.error = err;
      }
    }

    if (!!res.obj) {
      res.error = null;
    }

    return res;
  }

  function handleTabChange(tabIndex: number) {
    setActiveTabIndex(tabIndex);
    const docsTabIndex = formContent ? 2 : 1;
    const diffTabIndex = formContent ? 3 : 2;

    if (tabIndex === diffTabIndex) {
      setHasOpenedDiffEditor(true);
    }

    if (tabIndex === docsTabIndex) {
      const { obj: codeObjs } = getObjectsFromCode(code);
      setDocSpecs(codeObjs);
    }
  }

  function onUndo() {
    window.clearTimeout(lastCodeCheckHandler.current);
    setCode(originalCodeRef.current);
    setError('');
    if (monacoRef.current && editorRef.current) {
      const model =
        typeof editorRef.current.getModel === 'function' ? editorRef.current.getModel() : null;
      if (model) {
        monacoRef.current.editor.setModelMarkers(model, 'headlamp-yaml-parse', []);
      }
    }
    setResourceModifiedWarning(false);
    // The user is discarding their edits in favour of whatever server version
    // originalCodeRef was last rebased onto — let the save-baseline owner rebase too,
    // so a subsequent edit + save diffs against this version rather than the stale one.
    if (pendingBaselineItemRef.current) {
      onBaselineAccepted?.(pendingBaselineItemRef.current);
      pendingBaselineItemRef.current = null;
    }
  }

  const applyFunc = async (
    newItems: KubeObjectInterface[],
    clusterName: string,
    options?: ApplyOptions
  ) => {
    await Promise.allSettled(newItems.map(newItem => apply(newItem, clusterName, options))).then(
      (values: any) => {
        values.forEach((value: any, index: number) => {
          if (value.status === 'rejected') {
            let msg;
            const kind = newItems[index]?.kind || '';
            const name =
              newItems[index]?.metadata?.name || newItems[index]?.metadata?.generateName || '';
            const apiVersion = newItems[index]?.apiVersion || '';
            if (newItems.length === 1) {
              msg = t('translation|Failed to create {{ kind }} {{ name }}.', { kind, name });
            } else {
              msg = t('translation|Failed to create {{ kind }} {{ name }} in {{ apiVersion }}.', {
                kind,
                name,
                apiVersion,
              });
            }
            const errorDetail = value.reason?.message || msg;
            setError(errorDetail);
            setOpen?.(true);
            // throw msg;
            throw new Error(msg);
          }
        });
      }
    );

    if (!options?.dryRun) {
      onClose();
    }
  };

  function handleSave(mode: 'apply' | 'dryRun' = 'apply') {
    // Verify the YAML even means anything before trying to use it.
    const { obj, format, error } = getObjectsFromCode(code);
    if (!!error) {
      setError(t('Error parsing the code: {{error}}', { error: error.message }));
      return;
    }

    if (format !== code.format) {
      setCode(currentCode => ({ code: currentCode.code, format }));
    }

    if (!getObjectsFromCode(code)) {
      setError(t("Error parsing the code. Please verify it's valid YAML or JSON!"));
      return;
    }

    const newItemDefs = obj!;

    if (mode === 'dryRun') {
      const resourceNames = newItemDefs.map(
        newItemDef => newItemDef.metadata?.name || newItemDef.kind || t('translation|resource')
      );
      const clusterName = cluster || (item as KubeObjectIsh)?.cluster || getCluster() || '';

      setError('');
      dispatch(
        clusterAction(() => applyFunc(newItemDefs, clusterName, { dryRun: true }), {
          startMessage: t('translation|Running dry run for {{ newItemName }}…', {
            newItemName: resourceNames.join(','),
          }),
          cancelledMessage: t('translation|Cancelled dry run for {{ newItemName }}.', {
            newItemName: resourceNames.join(','),
          }),
          successMessage: t('translation|Dry run passed for {{ newItemName }}.', {
            newItemName: resourceNames.join(','),
          }),
          errorMessage: t('translation|Dry run failed for {{ newItemName }}.', {
            newItemName: resourceNames.join(','),
          }),
        })
      );
      return;
    }

    if (typeof onSave === 'string' && onSave === 'default') {
      const resourceNames = newItemDefs.map(
        newItemDef => newItemDef.metadata?.name || newItemDef.kind || t('translation|resource')
      );
      const clusterName = cluster || (item as KubeObjectIsh)?.cluster || getCluster() || '';

      setError('');
      dispatch(
        clusterAction(() => applyFunc(newItemDefs, clusterName), {
          startMessage: t('translation|Applying {{ newItemName }}…', {
            newItemName: resourceNames.join(','),
          }),
          cancelledMessage: t('translation|Cancelled applying {{ newItemName }}.', {
            newItemName: resourceNames.join(','),
          }),
          successMessage: t('translation|Applied {{ newItemName }}.', {
            newItemName: resourceNames.join(','),
          }),
          errorMessage: t('translation|Failed to apply {{ newItemName }}.', {
            newItemName: resourceNames.join(','),
          }),
        })
      );

      dispatchCreateEvent({
        status: EventStatus.CONFIRMED,
      });
    } else if (typeof onSave === 'function') {
      onSave!(obj);
    }
  }

  function makeEditor() {
    const language = originalCodeRef.current.format || 'yaml';
    return (
      <Box height="100%">
        {useSimpleEditor ? (
          <SimpleEditor id={editorId} language={language} value={code.code} onChange={onChange} />
        ) : (
          <Editor
            language={language}
            theme={theme.base === 'dark' ? 'vs-dark' : 'light'}
            value={code.code}
            options={editorOptions}
            onChange={onChange}
            onMount={(editor, monaco) => {
              handleEditorDidMount(editor, monaco);
              const textarea = editor.getDomNode()?.querySelector('textarea');
              if (textarea && editorId) {
                textarea.id = editorId;
              }
              // Escape exits the editor so Tab can reach the action buttons.
              // The precondition prevents stealing Escape from autocomplete, find, etc.
              editor.addCommand(
                monaco.KeyCode.Escape,
                () => {
                  // Find the first focusable button in DialogActions (the sibling
                  // of DialogContent) so Tab doesn't loop back into the editor.
                  const dialogContent = editor.getDomNode()?.closest('.MuiDialogContent-root');
                  const actions =
                    dialogContent?.parentElement?.querySelector('.MuiDialogActions-root');
                  const firstBtn = actions?.querySelector(
                    'button:not([disabled])'
                  ) as HTMLElement | null;
                  if (firstBtn) {
                    firstBtn.focus();
                  }
                },
                '!suggestWidgetVisible && !findWidgetVisible && !renameInputVisible && !parameterHintsVisible && !inSnippetMode && !editorHasMultipleSelections'
              );
            }}
            height="100%"
          />
        )}
      </Box>
    );
  }

  function makeDiffEditor() {
    const language = code.format || originalCodeRef.current.format || 'yaml';

    return (
      <Box height="100%">
        <DiffEditor
          original={originalCodeRef.current.code}
          modified={code.code}
          language={language}
          theme={theme.base === 'dark' ? 'vs-dark' : 'light'}
          height="100%"
          options={{
            automaticLayout: true,
            readOnly: true,
            renderSideBySide: true,
          }}
        />
      </Box>
    );
  }

  const errorLabel = error || errorMessage;

  // Every dismissal route (footer Close, Escape, backdrop click, title-bar X)
  // must go through here so unsaved edits always get a confirmation prompt.
  function handleCloseRequest() {
    // Read the refs at call time: the item-sync effect can rebase the
    // baseline without triggering a re-render, so a render-time value may be stale.
    const hasUnsavedChanges =
      !isReadOnly() && originalCodeRef.current.code !== codeRef.current.code;
    if (hasUnsavedChanges) {
      setShowCloseConfirm(true);
    } else {
      onClose();
    }
  }

  // In noDialog mode the editor is hosted inside an Activity, whose own
  // title-bar/taskbar close buttons never reach this component. Register
  // handleCloseRequest as the Activity's close guard so those routes get the
  // same unsaved-changes confirmation. Registered via a ref so the handler
  // the Activity stores always sees the current editor state.
  const [hostActivity] = useActivity();
  const closeGuardActivityId = noDialog ? hostActivity?.id : undefined;
  const hasCloseGuard = !!hostActivity?.onCloseRequest;
  const hostActivityMinimized = hostActivity?.minimized;
  const hostActivityRef = React.useRef(hostActivity);
  hostActivityRef.current = hostActivity;
  const handleCloseRequestRef = React.useRef(handleCloseRequest);
  handleCloseRequestRef.current = handleCloseRequest;
  // Re-register whenever the Activity has no guard, e.g. when EditButton
  // closes and relaunches the same ID without remounting this editor.
  React.useEffect(() => {
    if (!closeGuardActivityId || hasCloseGuard) {
      return;
    }
    Activity.update(closeGuardActivityId, {
      onCloseRequest: () => handleCloseRequestRef.current(),
      minimized: hostActivityMinimized,
    });
  }, [closeGuardActivityId, hasCloseGuard, hostActivityMinimized]);
  React.useEffect(() => {
    if (!closeGuardActivityId) {
      return;
    }
    return () => {
      Activity.update(closeGuardActivityId, {
        onCloseRequest: undefined,
        minimized: hostActivityRef.current?.minimized,
      });
    };
  }, [closeGuardActivityId]);

  let dialogTitle = title;
  if (!dialogTitle && item) {
    const itemName = (isKubeObjectIsh(item) && item.metadata?.name) || t('New Object');
    dialogTitle = isReadOnly()
      ? t('translation|View: {{ itemName }}', { itemName })
      : t('translation|Edit: {{ itemName }}', { itemName });
  }

  const dialogTitleId = useId('editor-dialog-title-');
  const editorId = useId('editor-textarea-');

  const handleUploadedCode: React.Dispatch<
    React.SetStateAction<{ code: string; format: string }>
  > = next => {
    window.clearTimeout(lastCodeCheckHandler.current);
    const nextCode = typeof next === 'function' ? next(codeRef.current) : next;
    const { error: err, format } = getObjectsFromCode({
      code: nextCode.code || '',
      format: nextCode.format || originalCodeRef.current.format,
    });
    if (!useSimpleEditor && monacoRef.current && editorRef.current) {
      const model =
        typeof editorRef.current.getModel === 'function' ? editorRef.current.getModel() : null;
      if (model) {
        monacoRef.current.editor.setModelMarkers(model, 'headlamp-yaml-parse', []);
      }
    }
    setError(err?.message || '');
    setCode({ code: nextCode.code, format });
    if (onEditorChanged) {
      onEditorChanged(nextCode.code);
    }
  };

  const content = !item ? (
    <Loader title={t('Loading editor')} />
  ) : (
    <React.Fragment>
      {uploadFiles ? (
        <UploadDialog setUploadFiles={setUploadFiles} setCode={handleUploadedCode} />
      ) : (
        ''
      )}
      <DialogContent
        sx={{
          minHeight: noDialog ? 0 : '400px',
          height: '80%',
          overflowY: 'auto',
          display: 'flex',
          flexDirection: 'column',
          px: { xs: 0, sm: 3 },
        }}
      >
        <Box py={1}>
          <Grid container spacing={2} justifyContent="space-between">
            {
              actions.length > 0 ? (
                actions.map((action, i) => (
                  <Grid item key={`editor_action_${i}`}>
                    {action}
                  </Grid>
                ))
              ) : (
                <Grid item></Grid>
              ) // Just to keep the layout consistent.
            }
            <Grid item>
              <FormGroup row>
                {allowToHideManagedFields && (
                  <FormControlLabel
                    control={
                      <Switch
                        checked={hideManagedFields}
                        onChange={() => setHideManagedFields(() => !hideManagedFields)}
                        name="hideManagedFields"
                      />
                    }
                    label={t('Hide Managed Fields')}
                  />
                )}
                <FormControlLabel
                  control={
                    <Switch
                      checked={useSimpleEditor}
                      onChange={() => setUseSimpleEditor(() => !useSimpleEditor)}
                      name="useSimpleEditor"
                    />
                  }
                  label={t('Use minimal editor')}
                />
                <Button
                  variant="contained"
                  onClick={() => {
                    setUploadFiles(true);
                  }}
                >
                  {t('translation|Upload File/URL')}
                </Button>
                {toolbarActions &&
                  toolbarActions.map((action, i) => (
                    <React.Fragment key={`toolbar_action_${i}`}>{action}</React.Fragment>
                  ))}
              </FormGroup>
            </Grid>
          </Grid>
        </Box>
        {resourceModifiedWarning && (
          <Alert
            severity="warning"
            onClose={() => setResourceModifiedWarning(false)}
            sx={{ mb: 1 }}
          >
            {t(
              'translation|This resource was modified while you were editing. Your changes may conflict with the latest version.'
            )}
          </Alert>
        )}
        {isReadOnly() ? (
          makeEditor()
        ) : (
          <Tabs
            onTabChanged={handleTabChange}
            ariaLabel={t('translation|Editor')}
            tabs={[
              {
                label: t('translation|Editor'),
                component: makeEditor(),
              },
              ...(formContent
                ? [
                    {
                      label: t('translation|Form'),
                      component: (
                        <Box sx={{ height: '100%', overflowY: 'auto' }}>{formContent}</Box>
                      ),
                    },
                  ]
                : []),
              {
                label: t('translation|Documentation'),
                component: (
                  <Box sx={{ height: '100%', overflowY: 'auto' }}>
                    <DocsViewer docSpecs={Array.isArray(docSpecs) ? docSpecs : []} />
                  </Box>
                ),
              },
              {
                label: t('translation|Review Changes'),
                component: hasOpenedDiffEditor ? makeDiffEditor() : null,
              },
            ]}
          />
        )}
      </DialogContent>
      <DialogActions>
        {!isReadOnly() && (
          <ConfirmButton
            disabled={originalCodeRef.current.code === code.code}
            color="secondary"
            variant="contained"
            aria-label={t('translation|Undo')}
            onConfirm={onUndo}
            confirmTitle={t('translation|Are you sure?')}
            confirmDescription={t(
              'This will discard your changes in the editor. Do you want to proceed?'
            )}
            aria-controls={editorId}
          >
            {t('translation|Undo Changes')}
          </ConfirmButton>
        )}
        <div style={{ flex: '1 0 0' }} />
        {errorLabel && <Typography color="error">{errorLabel}</Typography>}
        <div style={{ flex: '1 0 0' }} />
        <Button
          onClick={handleCloseRequest}
          color="secondary"
          variant="contained"
          aria-controls={editorId}
        >
          {t('translation|Close')}
        </Button>
        {!isReadOnly() && (
          <Button
            onClick={() => handleSave('dryRun')}
            color="secondary"
            variant="contained"
            disabled={
              originalCodeRef.current.code === code.code ||
              !!error ||
              (activeTabIndex === 1 && !!formInvalid)
            }
            aria-controls={editorId}
            sx={{ whiteSpace: 'nowrap' }}
          >
            {t('translation|Dry Run')}
          </Button>
        )}
        {!isReadOnly() && (
          <Button
            onClick={() => handleSave('apply')}
            color="primary"
            variant="contained"
            disabled={
              originalCodeRef.current.code === code.code ||
              !!error ||
              (activeTabIndex === 1 && !!formInvalid)
            }
            aria-controls={editorId}
            sx={{ whiteSpace: 'nowrap' }}
          >
            {saveLabel || t('translation|Save & Apply')}
          </Button>
        )}
      </DialogActions>
      <ConfirmDialog
        open={showCloseConfirm}
        title={t('translation|Are you sure?')}
        description={t(
          'You have unsaved changes in the editor. Closing will discard them. Do you want to proceed?'
        )}
        handleClose={() => setShowCloseConfirm(false)}
        onConfirm={onClose}
      />
    </React.Fragment>
  );

  if (!other.open && !other.keepMounted) {
    return null;
  }

  if (noDialog) {
    return content;
  }

  return (
    <Dialog
      title={dialogTitle}
      aria-busy={!item}
      maxWidth="lg"
      scroll="paper"
      fullWidth
      withFullScreen
      onClose={handleCloseRequest}
      {...other}
      aria-labelledby={dialogTitleId}
      titleProps={{
        id: dialogTitleId,
      }}
    >
      {content}
    </Dialog>
  );
}

export function ViewDialog(props: Omit<EditorDialogProps, 'onSave'>) {
  return <EditorDialog {...props} onSave={null} />;
}
