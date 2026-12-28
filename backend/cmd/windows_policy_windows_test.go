//go:build windows

/*
Copyright 2026 The Kubernetes Authors

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

package main

import (
	"errors"

	"testing"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"

	"github.com/stretchr/testify/assert"

	"github.com/stretchr/testify/require"
)

type fakeWindowsPolicyKey struct {
	value     string
	valueErr  error
	closeErr  error
	closeCall int
}

func (k *fakeWindowsPolicyKey) GetStringValue(string) (string, uint32, error) {
	return k.value, 0, k.valueErr
}

func (k *fakeWindowsPolicyKey) Close() error {
	k.closeCall++
	return k.closeErr
}

func withWindowsPolicyKey(t *testing.T, key windowsPolicyKey, err error) {
	t.Helper()
	previous := openWindowsPolicyKey
	openWindowsPolicyKey = func(registry.Key, string, uint32) (windowsPolicyKey, error) {
		return key, err
	}
	t.Cleanup(func() { openWindowsPolicyKey = previous })
}

func withWindowsPathAPIs(
	t *testing.T,
	known func(*windows.KNOWNFOLDERID, uint32) (string, error),
	systemDirectory func() (string, error),
) {
	t.Helper()
	previousKnown := nativeKnownFolderPath
	previousSystem := nativeWindowsDirectory
	nativeKnownFolderPath = known
	nativeWindowsDirectory = systemDirectory
	t.Cleanup(func() {
		nativeKnownFolderPath = previousKnown
		nativeWindowsDirectory = previousSystem
	})
}

func TestResolveWindowsProgramDataErrors(t *testing.T) {
	withWindowsPathAPIs(
		t,
		func(*windows.KNOWNFOLDERID, uint32) (string, error) {
			return `D:\Data\..\ProgramData`, nil
		},
		func() (string, error) {
			t.Fatal("system directory should not be queried after known-folder success")
			return "", nil
		},
	)
	programData, err := resolveWindowsProgramData()
	require.NoError(t, err)
	assert.Equal(t, `D:\ProgramData`, programData)

	lookupErr := errors.New("known folder unavailable")
	withWindowsPathAPIs(
		t,
		func(*windows.KNOWNFOLDERID, uint32) (string, error) {
			return "", lookupErr
		},
		func() (string, error) {
			return `E:\Windows`, nil
		},
	)
	programData, err = resolveWindowsProgramData()
	require.NoError(t, err)
	assert.Equal(t, `E:\ProgramData`, programData)

	systemErr := errors.New("system directory unavailable")
	withWindowsPathAPIs(
		t,
		func(*windows.KNOWNFOLDERID, uint32) (string, error) {
			return "", lookupErr
		},
		func() (string, error) {
			return "", systemErr
		},
	)
	_, err = resolveWindowsProgramData()
	require.ErrorIs(t, err, systemErr)

	withWindowsPathAPIs(
		t,
		func(*windows.KNOWNFOLDERID, uint32) (string, error) {
			return "", lookupErr
		},
		func() (string, error) {
			return `Windows`, nil
		},
	)
	_, err = resolveWindowsProgramData()
	require.ErrorContains(t, err, "resolving Windows system volume")
}

func TestReadWindowsPolicyRegistryErrors(t *testing.T) {
	withWindowsPolicyKey(t, nil, registry.ErrNotExist)
	output, err := readWindowsPolicy("headlamp")
	require.NoError(t, err)
	assert.False(t, output.Found)

	accessErr := errors.New("access denied")

	withWindowsPolicyKey(t, nil, accessErr)

	_, err = readWindowsPolicy("headlamp")

	require.ErrorIs(t, err, accessErr)

	key := &fakeWindowsPolicyKey{valueErr: registry.ErrUnexpectedType}

	withWindowsPolicyKey(t, key, nil)

	output, err = readWindowsPolicy("headlamp")

	require.NoError(t, err)

	assert.True(t, output.Found)

	assert.True(t, output.InvalidType)

	assert.Equal(t, 1, key.closeCall)

	valueErr := errors.New("query failed")

	withWindowsPolicyKey(t, &fakeWindowsPolicyKey{valueErr: valueErr}, nil)

	_, err = readWindowsPolicy("headlamp")

	require.ErrorIs(t, err, valueErr)

}

func TestReadWindowsPolicyRegistryValues(t *testing.T) {
	missing := &fakeWindowsPolicyKey{valueErr: registry.ErrNotExist}

	withWindowsPolicyKey(t, missing, nil)

	output, err := readWindowsPolicy("headlamp")

	require.NoError(t, err)

	assert.False(t, output.Found)

	valueKey := &fakeWindowsPolicyKey{value: `{"backend":{}}`}

	withWindowsPolicyKey(t, valueKey, nil)

	output, err = readWindowsPolicy("headlamp")

	require.NoError(t, err)

	assert.True(t, output.Found)

	require.NotNil(t, output.RawPolicy)

	assert.JSONEq(t, `{"backend":{}}`, *output.RawPolicy)

	assert.Equal(t, 1, valueKey.closeCall)

}
