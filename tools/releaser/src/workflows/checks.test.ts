// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkChartLayers, checkNotarization } from './checks.js';

test('two successful notarizations of one architecture cannot replace the other', () => {
  const x86 = 'verify-notarization (x86)';
  const arm = 'verify-notarization (arm64)';
  checkNotarization('123', [arm, 'build-mac', x86]);
  for (const jobs of [
    [x86, x86],
    [arm, arm],
    [x86, 'verify-notarization (arm64) skipped'],
  ]) {
    assert.throws(() => checkNotarization('123', jobs), /Mac run 123/);
  }
});

const archive = 'a'.repeat(64);
const provenance = 'b'.repeat(64);

test('Helm recovery compares both OCI digests with the correct layer types regardless of order', () => {
  const ref = 'ghcr.io/kubernetes-sigs/headlamp/charts/headlamp:0.47.0';
  const chart = {
    mediaType: 'application/vnd.cncf.helm.chart.content.v1.tar+gzip',
    digest: `sha256:${archive}`,
  };
  const proof = {
    mediaType: 'application/vnd.cncf.helm.chart.provenance.v1.prov',
    digest: `sha256:${provenance}`,
  };
  checkChartLayers(ref, [proof, chart], archive, provenance);
  for (const layers of [
    [chart],
    [proof],
    [chart, proof, { ...chart, digest: proof.digest }],
    [chart, proof, proof],
    [chart, { ...proof, digest: chart.digest }],
    [
      { ...proof, digest: chart.digest },
      { ...chart, digest: proof.digest },
    ],
  ]) {
    assert.throws(
      () => checkChartLayers(ref, layers, archive, provenance),
      /Refusing to overwrite/
    );
  }
});
