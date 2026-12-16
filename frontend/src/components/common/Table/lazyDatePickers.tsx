/*
 * Copyright 2026 The Kubernetes Authors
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

import React, { Suspense } from 'react';

const LazyDatePicker = React.lazy(() =>
  import('@mui/x-date-pickers/DatePicker/DatePicker').then(mod => ({
    default: mod.DatePicker,
  }))
);

const LazyDateTimePicker = React.lazy(() =>
  import('@mui/x-date-pickers/DateTimePicker/DateTimePicker').then(mod => ({
    default: mod.DateTimePicker,
  }))
);

const LazyTimePicker = React.lazy(() =>
  import('@mui/x-date-pickers/TimePicker/TimePicker').then(mod => ({
    default: mod.TimePicker,
  }))
);

/**
 * Lazy wrappers for the @mui/x-date-pickers components that material-react-table
 * always imports. Headlamp's tables have no date or time filters, so this keeps
 * ~190 KB out of initial startup and loads a picker only if one is rendered.
 */
export const DatePicker = React.forwardRef(function DatePicker(props: any, ref: any) {
  return (
    <Suspense fallback={null}>
      <LazyDatePicker {...props} ref={ref} />
    </Suspense>
  );
});

export const DateTimePicker = React.forwardRef(function DateTimePicker(props: any, ref: any) {
  return (
    <Suspense fallback={null}>
      <LazyDateTimePicker {...props} ref={ref} />
    </Suspense>
  );
});

export const TimePicker = React.forwardRef(function TimePicker(props: any, ref: any) {
  return (
    <Suspense fallback={null}>
      <LazyTimePicker {...props} ref={ref} />
    </Suspense>
  );
});
