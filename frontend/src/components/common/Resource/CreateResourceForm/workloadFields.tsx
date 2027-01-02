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

import { Icon } from '@iconify/react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import MenuItem from '@mui/material/MenuItem';
import Typography from '@mui/material/Typography';
import _ from 'lodash';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { useId } from '../../../../lib/util';
import {
  buildLabelRows,
  duplicateLabelKeys,
  FieldLabel,
  FormTextField,
  labelMapsEqual,
  LabelRow,
  labelRowsToMap,
  nextLabelRowId,
} from './CreateResourceForm';

/** Props for {@link ContainerTextField}.
 *  Each entry in `value` represents a container spec with fields like
 *  `name`, `image`, `imagePullPolicy`, and `ports`. */
export interface ContainerTextFieldProps {
  /** Current list of container objects. */
  value: Record<string, any>[];
  /** Called with the updated container list when any container is added, removed, or edited. */
  onChange: (containers: Record<string, any>[]) => void;
  /** Group label displayed above the container rows. */
  label?: string;
  /** Marks the group as required (renders an asterisk after the label). */
  required?: boolean;
  /** Optional helper text shown via an info-icon tooltip next to the label. */
  helperText?: string;
  /** Show a `Command` column that edits `container.command` (string[]).
   *  Off by default — Job/CronJob templates opt in. */
  showCommand?: boolean;
}

const IMAGE_PULL_POLICIES = ['Always', 'IfNotPresent', 'Never'];

let containerRowIdCounter = 0;
const nextContainerRowId = () => `container-${++containerRowIdCounter}`;

/** Parse a Command input string into a `container.command` array. Accepts
 *  a JSON array (`["perl", "-wle", "print bpi(2000)"]`) or a shell-like
 *  string with single or double quotes to keep spaces inside a token. */
export function parseCommand(input: string): string[] {
  const s = input.trim();
  if (s === '') return [];
  if (s.startsWith('[')) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed) && parsed.every(x => typeof x === 'string')) {
        return parsed;
      }
    } catch {
      // fall through to shell-like split
    }
  }
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let hasCur = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < s.length) {
        cur += s[++i];
        hasCur = true;
      } else {
        cur += ch;
        hasCur = true;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch as '"' | "'";
      hasCur = true;
    } else if (/\s/.test(ch)) {
      if (hasCur) {
        tokens.push(cur);
        cur = '';
        hasCur = false;
      }
    } else if (ch === '\\' && i + 1 < s.length) {
      cur += s[++i];
      hasCur = true;
    } else {
      cur += ch;
      hasCur = true;
    }
  }
  if (hasCur) tokens.push(cur);
  return tokens;
}

/** Render a `container.command` array as an editable JSON array string.
 *  Uses JSON notation so it round-trips cleanly through {@link parseCommand}
 *  and matches the format Kubernetes specs use. */
export function formatCommand(cmd: unknown): string {
  if (!Array.isArray(cmd)) return typeof cmd === 'string' ? cmd : '';
  if (cmd.length === 0) return '';
  return JSON.stringify(cmd);
}

/** Controlled text input for container command that stores raw text locally
 *  and only parses into string[] on blur. Prevents the cursor from jumping
 *  while typing spaces. */
function CommandInput(props: { value: unknown; onChange: (parsed: string[]) => void }) {
  const { value, onChange } = props;
  const { t } = useTranslation(['translation']);
  const [raw, setRaw] = React.useState(() => formatCommand(value));
  const [focused, setFocused] = React.useState(false);

  // Sync from external changes (e.g. YAML editor), but NOT while the user
  // is actively typing — that would overwrite their in-progress input.
  const lastValueRef = React.useRef(value);
  React.useEffect(() => {
    if (focused) return;
    const prev = JSON.stringify(lastValueRef.current);
    const next = JSON.stringify(value);
    if (prev !== next) {
      lastValueRef.current = value;
      setRaw(formatCommand(value));
    }
  }, [value, focused]);

  function handleBlur() {
    setFocused(false);
    const parsed = parseCommand(raw);
    lastValueRef.current = parsed;
    onChange(parsed);
    setRaw(formatCommand(parsed));
  }

  return (
    <Box sx={{ width: '50%', mt: 1 }}>
      <FieldLabel
        label={t('translation|Command')}
        helperText={t('translation|JSON array of command tokens, e.g. ["sh", "-c", "echo hello"].')}
      />
      <FormTextField
        value={raw}
        onChange={e => setRaw(e.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={handleBlur}
        inputProps={{ 'aria-label': t('translation|Container command') }}
      />
    </Box>
  );
}

/** Editable list of containers (name + image + pull policy per row).
 *  Fill in the bottom inputs and click + to add. Existing containers appear
 *  above as editable rows with × to remove. */
export function ContainerTextField(props: ContainerTextFieldProps) {
  const { value, onChange, label, required, helperText, showCommand } = props;
  const { t } = useTranslation(['translation']);
  const groupLabelId = useId('container-group-');
  const safeValue = Array.isArray(value) ? value : [];
  const [rowIds, setRowIds] = React.useState<string[]>(() =>
    safeValue.map(() => nextContainerRowId())
  );

  // Keep row IDs in sync when value changes externally (e.g. YAML editor).
  React.useEffect(() => {
    setRowIds(prev => {
      if (prev.length === safeValue.length) return prev;
      if (prev.length < safeValue.length) {
        const next = [...prev];
        while (next.length < safeValue.length) {
          next.push(nextContainerRowId());
        }
        return next;
      }
      return prev.slice(0, safeValue.length);
    });
  }, [safeValue.length]);

  function handleAdd() {
    setRowIds(prev => [...prev, nextContainerRowId()]);
    onChange([
      ...safeValue,
      { name: '', image: '', ports: [{ containerPort: 80 }], imagePullPolicy: 'Always' },
    ]);
  }

  function handleRemove(index: number) {
    setRowIds(prev => prev.filter((_, i) => i !== index));
    onChange(safeValue.filter((_, i) => i !== index));
  }

  function handleEdit(index: number, field: string, newVal: string) {
    onChange(
      safeValue.map((rawC, i) => {
        if (i !== index) return rawC;
        const c =
          rawC && typeof rawC === 'object' && !Array.isArray(rawC)
            ? (rawC as Record<string, any>)
            : {};
        if (field === 'containerPort') {
          const portNum = parseInt(newVal, 10);
          const rest = _.omit(c, ['containerPort']);
          const existingPorts: any[] = Array.isArray(c?.ports) ? c.ports : [];
          const firstPort: Record<string, any> =
            existingPorts.length > 0 &&
            typeof existingPorts[0] === 'object' &&
            existingPorts[0] !== null
              ? existingPorts[0]
              : {};
          const remainingPorts = existingPorts.slice(1);

          if (!isNaN(portNum) && portNum > 0) {
            const updatedFirstPort = { ...firstPort, containerPort: portNum };
            return { ...rest, ports: [updatedFirstPort, ...remainingPorts] };
          }

          // When input is empty or invalid, preserve remaining ports and any metadata on
          // the first port so unrelated ports/metadata are not deleted and the second port
          // is not shifted to index 0.
          const updatedFirstPort = _.omit(firstPort, ['containerPort']);
          const hasFirstPortMetadata = Object.keys(updatedFirstPort).length > 0;

          if (hasFirstPortMetadata || remainingPorts.length > 0) {
            return { ...rest, ports: [updatedFirstPort, ...remainingPorts] };
          }

          return _.omit(rest, ['ports']);
        }
        return { ...c, [field]: newVal };
      })
    );
  }

  function getPort(container: Record<string, any>): string {
    const port = container?.ports?.[0]?.containerPort ?? container?.containerPort;
    return port !== null && port !== undefined ? String(port) : '';
  }

  return (
    <Box role="group" aria-labelledby={groupLabelId}>
      {(label || helperText) && (
        <FieldLabel id={groupLabelId} label={label} required={required} helperText={helperText} />
      )}
      {safeValue.map((rawContainer, index) => {
        const container =
          rawContainer && typeof rawContainer === 'object' && !Array.isArray(rawContainer)
            ? (rawContainer as Record<string, any>)
            : {};
        const invalidPortIndices = Array.isArray(container.ports)
          ? container.ports
              .map((p: any, portIndex: number) =>
                p &&
                typeof p === 'object' &&
                Number.isInteger(p.containerPort) &&
                p.containerPort >= 1 &&
                p.containerPort <= 65535
                  ? -1
                  : portIndex
              )
              .filter(portIndex => portIndex >= 0)
          : [];
        const hasPortError =
          container.ports !== undefined &&
          container.ports !== null &&
          (!Array.isArray(container.ports) || invalidPortIndices.includes(0));
        return (
          <Box
            key={rowIds[index] ?? `container-fallback-${index}`}
            sx={{
              display: 'flex',
              flexDirection: 'column',
              gap: 1,
              mt: 2,
              mb: 2,
              ...(index > 0 && {
                pt: 2,
                borderTop: 1,
                borderColor: 'divider',
              }),
            }}
          >
            <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
              <FormTextField
                label={t('translation|Name') + ' *'}
                value={container.name ?? ''}
                onChange={e => handleEdit(index, 'name', e.target.value)}
                inputProps={{ 'aria-label': t('translation|Container name') }}
              />
              <FormTextField
                label={t('translation|Image') + ' *'}
                value={container.image ?? ''}
                onChange={e => handleEdit(index, 'image', e.target.value)}
                inputProps={{ 'aria-label': t('translation|Container image') }}
              />
              <FormTextField
                label={t('translation|Container Port')}
                value={getPort(container)}
                onChange={e => handleEdit(index, 'containerPort', e.target.value)}
                inputProps={{ 'aria-label': t('translation|Container port') }}
                type="number"
                error={hasPortError}
                helperText={
                  hasPortError
                    ? t('translation|Please enter a valid port number (1-65535).')
                    : undefined
                }
              />
              <IconButton
                onClick={() => handleRemove(index)}
                color="default"
                size="small"
                aria-label={t('translation|Remove container {{ name }}', {
                  name: container.name ?? index,
                })}
              >
                <Icon icon="mdi:close-circle" width={24} height={24} />
              </IconButton>
            </Box>
            {invalidPortIndices
              .filter(portIndex => portIndex > 0)
              .map(portIndex => (
                <Typography key={portIndex} variant="caption" color="error" role="alert">
                  {t('translation|Port {{ index }} is invalid. Fix it in the Editor tab.', {
                    index: portIndex + 1,
                  })}
                </Typography>
              ))}
            {showCommand && (
              <CommandInput
                value={container.command}
                onChange={parsed => {
                  onChange(safeValue.map((c, i) => (i !== index ? c : { ...c, command: parsed })));
                }}
              />
            )}
            <Box sx={{ width: 220, mt: 1 }}>
              <FormTextField
                label={t('translation|Pull Policy')}
                value={container.imagePullPolicy ?? 'Always'}
                onChange={e => handleEdit(index, 'imagePullPolicy', e.target.value)}
                inputProps={{ 'aria-label': t('translation|Image pull policy') }}
                select
              >
                {IMAGE_PULL_POLICIES.map(p => (
                  <MenuItem key={p} value={p}>
                    {p}
                  </MenuItem>
                ))}
              </FormTextField>
            </Box>
          </Box>
        );
      })}
      <Box sx={{ mt: 2 }}>
        <Button
          onClick={handleAdd}
          color="primary"
          size="small"
          aria-label={t('translation|Add container')}
        >
          <Icon icon="mdi:plus-circle" width={24} height={24} />
          <Typography variant="body2" sx={{ ml: 0.5 }}>
            {t('translation|New Container')}
          </Typography>
        </Button>
      </Box>
    </Box>
  );
}

export interface PodLabelsEditorProps {
  /** Current full pod template labels map (locked entries + extras). */
  value: Record<string, string>;
  /** Labels mirrored from the selector. Rendered disabled with no delete. */
  lockedLabels: Record<string, string>;
  /** Called with the updated full pod template labels map. */
  onChange: (labels: Record<string, string>) => void;
  /** Called when the editor's validity changes. When it is set, an editable row
   *  whose key matches another editable row or a locked key is marked with an
   *  error and the editor is invalid while any exist, since that row's value
   *  would be dropped. */
  onValidityChange?: (valid: boolean) => void;
}

/** Pod template labels editor. Rows whose key is in `lockedLabels` (mirrored
 *  from the selector) render disabled with no delete. Other rows are fully
 *  editable; both end up in `spec.template.metadata.labels`. */
export function PodLabelsEditor(props: PodLabelsEditorProps) {
  const { value, lockedLabels, onChange, onValidityChange } = props;
  const { t } = useTranslation(['translation']);

  /** Editable rows = full value minus locked keys. */
  function extrasFromValue(full: Record<string, string>): Record<string, string> {
    const extras: Record<string, string> = {};
    for (const [k, v] of Object.entries(full ?? {})) {
      if (!Object.prototype.hasOwnProperty.call(lockedLabels, k)) extras[k] = v;
    }
    return extras;
  }

  const [extraRows, setExtraRows] = React.useState<LabelRow[]>(() =>
    buildLabelRows(extrasFromValue(value))
  );
  /** Last full map we emitted. Lets us tell our own echo apart from an
   *  outside change (e.g. YAML editor) and re-seed rows only when needed. */
  const lastEmittedRef = React.useRef<Record<string, string>>({
    ...lockedLabels,
    ...labelRowsToMap(extraRows),
  });

  /** The locked labels the rows were last synced with, to tell a selector edit apart. */
  const previousLockedRef = React.useRef(lockedLabels);

  React.useEffect(() => {
    const previousLocked = previousLockedRef.current;
    previousLockedRef.current = lockedLabels;
    const merged = { ...lockedLabels, ...value };
    // The selector alone can lose a key, e.g. in the YAML editor. The labels are the same
    // then, but the rows still have to show the one that is no longer locked.
    if (
      labelMapsEqual(merged, lastEmittedRef.current) &&
      labelMapsEqual(lockedLabels, previousLocked)
    ) {
      return;
    }
    lastEmittedRef.current = merged;
    const incoming = extrasFromValue(value ?? {});
    const rows = labelRowsToMap(extraRows);
    // Keys the selector no longer has. A selector edit in the form leaves them out of
    // the pod labels, while a row may still hold one that it was locked over.
    const freed = Object.keys(previousLocked).filter(
      key => !Object.prototype.hasOwnProperty.call(lockedLabels, key)
    );
    const expected = Object.fromEntries(
      Object.entries(extrasFromValue(rows)).filter(([key]) => !freed.includes(key))
    );
    // A selector edit leaves the other labels as they were. Keep the rows then, so a
    // repeated key the user hasn't fixed yet isn't lost by rebuilding them from the map,
    // which keeps only the first row of each key, and give a row whose key the selector
    // freed its value back.
    if (labelMapsEqual(incoming, expected)) {
      if (freed.some(key => Object.prototype.hasOwnProperty.call(rows, key))) {
        commit(extraRows);
      }
      return;
    }
    setExtraRows(buildLabelRows(incoming));
    // extrasFromValue and commit close over lockedLabels; both are in deps. extraRows
    // is left out on purpose: running on our own row edits would compare them against
    // a value that hasn't caught up yet.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, lockedLabels]);

  // Editable keys that collide with another editable row or a locked key. A
  // commit merges extras under lockedLabels, so either kind drops the row's
  // value without the user noticing; flag them instead.
  const duplicateKeys = React.useMemo(() => {
    const keys = extraRows.map(r => r.key);
    const dupes = duplicateLabelKeys(keys);
    for (const key of keys) {
      if (key && Object.prototype.hasOwnProperty.call(lockedLabels, key)) {
        dupes.add(key);
      }
    }
    return dupes;
  }, [extraRows, lockedLabels]);
  const isMarkedDuplicate = (key: string) => !!onValidityChange && duplicateKeys.has(key);
  // Report only when validity flips. The callback is read from a ref, so a new
  // function on every render doesn't re-run the report.
  const reportedValidity = onValidityChange ? duplicateKeys.size === 0 : undefined;
  const onValidityChangeRef = React.useRef(onValidityChange);
  React.useEffect(() => {
    onValidityChangeRef.current = onValidityChange;
  });
  React.useEffect(() => {
    if (reportedValidity !== undefined) onValidityChangeRef.current?.(reportedValidity);
  }, [reportedValidity]);

  function commit(nextExtras: LabelRow[]) {
    setExtraRows(nextExtras);
    const extrasMap = labelRowsToMap(nextExtras);
    // Locked entries win on key collision so selector edits aren't
    // shadowed by a same-key extra.
    const full = { ...extrasMap, ...lockedLabels };
    lastEmittedRef.current = full;
    onChange(full);
  }

  function addRow() {
    const used = new Set([...extraRows.map(r => r.key), ...Object.keys(lockedLabels)]);
    let nextKey = 'new-label';
    let idx = 1;
    while (used.has(nextKey)) {
      idx += 1;
      nextKey = `new-label-${idx}`;
    }
    commit([...extraRows, { id: nextLabelRowId(), key: nextKey, value: '' }]);
  }

  function handleDelete(id: string) {
    commit(extraRows.filter(r => r.id !== id));
  }

  function handleKeyEdit(id: string, newKeyVal: string) {
    commit(extraRows.map(r => (r.id === id ? { ...r, key: newKeyVal } : r)));
  }

  function handleValueEdit(id: string, newValue: string) {
    commit(extraRows.map(r => (r.id === id ? { ...r, value: newValue } : r)));
  }

  const lockedEntries = Object.entries(lockedLabels ?? {});

  return (
    <Box>
      {lockedEntries.map(([k, v]) => (
        <Box
          key={`locked-${k}`}
          sx={{ display: 'flex', gap: 1, alignItems: 'center', mt: 2, mb: 2 }}
        >
          <FormTextField
            label={t('translation|Key')}
            value={k}
            disabled
            inputProps={{ 'aria-label': t('translation|Label key'), readOnly: true }}
          />
          <FormTextField
            label={t('translation|Value')}
            value={v}
            disabled
            inputProps={{ 'aria-label': t('translation|Label value'), readOnly: true }}
          />
        </Box>
      ))}
      {extraRows.map(r => (
        <Box key={r.id} sx={{ display: 'flex', gap: 1, alignItems: 'center', mt: 2, mb: 2 }}>
          <FormTextField
            label={t('translation|Key')}
            value={r.key}
            onChange={e => handleKeyEdit(r.id, e.target.value)}
            inputProps={{ 'aria-label': t('translation|Label key') }}
            error={isMarkedDuplicate(r.key)}
            helperText={
              isMarkedDuplicate(r.key)
                ? t('translation|This key is used by another row; only the first value is kept.')
                : undefined
            }
          />
          <FormTextField
            label={t('translation|Value')}
            value={r.value}
            onChange={e => handleValueEdit(r.id, e.target.value)}
            inputProps={{ 'aria-label': t('translation|Label value') }}
          />
          <IconButton
            onClick={() => handleDelete(r.id)}
            color="default"
            size="small"
            aria-label={t('translation|Remove label {{ label }}', {
              label: `${r.key}=${r.value}`,
            })}
          >
            <Icon icon="mdi:close-circle" width={24} height={24} />
          </IconButton>
        </Box>
      ))}
      <Box sx={{ mt: 2 }}>
        <Button
          onClick={addRow}
          color="primary"
          size="small"
          aria-label={t('translation|Add label')}
        >
          <Icon icon="mdi:plus-circle" width={24} height={24} />
          <Typography variant="body2" sx={{ ml: 0.5 }}>
            {t('translation|New Label')}
          </Typography>
        </Button>
      </Box>
    </Box>
  );
}
