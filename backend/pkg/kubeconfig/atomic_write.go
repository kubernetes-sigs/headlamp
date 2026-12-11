/*
Copyright 2026 The Kubernetes Authors.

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

package kubeconfig

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"

	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

// kubeConfigFileMode is the mode clientcmd.WriteToFile gives a new kubeconfig.
const kubeConfigFileMode fs.FileMode = 0o600

// writeKubeConfigFile writes config to the kubeconfig file at path like
// clientcmd.WriteToFile, but replaces the file atomically, so a failed or
// interrupted write leaves the existing file untouched and a concurrent reader
// never sees a truncated one.
func writeKubeConfigFile(config clientcmdapi.Config, path string) error {
	data, err := clientcmd.Write(config)
	if err != nil {
		return err
	}

	return atomicWriteFile(path, data)
}

// atomicWriteFile replaces the file at path with data. The data is written to
// a temporary file in the same directory, which is then renamed over the
// target. A symlink at path is followed, as writing in place would, so the
// link itself is kept. An existing file keeps its permission bits; a new one
// gets kubeConfigFileMode. A read-only file is not replaced, as it could not
// be written in place either.
//
// Renaming fails with EBUSY or EXDEV where the file is a mount point, as a
// single file bind-mounted into a container is. The data is then written in
// place instead, which is not atomic but is what was done before.
func atomicWriteFile(path string, data []byte) error {
	target := path
	perm := kubeConfigFileMode

	if resolved, err := filepath.EvalSymlinks(path); err == nil {
		target = resolved
	}

	if info, err := os.Stat(target); err == nil {
		if info.Mode().Perm()&0o200 == 0 {
			return fmt.Errorf("refusing to replace read-only file %q: %w", target, fs.ErrPermission)
		}

		perm = info.Mode().Perm()
	}

	dir := filepath.Dir(target)

	if err := os.MkdirAll(dir, 0o750); err != nil {
		return err
	}

	tmpPath, err := writeTempFile(dir, "."+filepath.Base(target)+".tmp-*", data, perm)
	if err != nil {
		return fmt.Errorf("writing temporary file for %q: %w", target, err)
	}

	if err := os.Rename(tmpPath, target); err != nil {
		_ = os.Remove(tmpPath)

		if errors.Is(err, syscall.EBUSY) || errors.Is(err, syscall.EXDEV) {
			return os.WriteFile(target, data, perm)
		}

		return fmt.Errorf("replacing %q: %w", target, err)
	}

	syncDir(dir)

	return nil
}

// writeTempFile writes data to a new file in dir, named after pattern as in
// os.CreateTemp, and returns its path. The file is removed if that fails.
func writeTempFile(dir, pattern string, data []byte, perm fs.FileMode) (name string, err error) {
	tmp, err := os.CreateTemp(dir, pattern)
	if err != nil {
		return "", err
	}

	defer func() {
		if err != nil {
			_ = tmp.Close()
			_ = os.Remove(tmp.Name())
		}
	}()

	// File.Write returns an error for a short write.
	if _, err = tmp.Write(data); err != nil {
		return "", err
	}

	if err = tmp.Chmod(perm); err != nil {
		return "", err
	}

	// Flush the data before the rename, so a crash can't leave the new name
	// pointing at an empty file.
	if err = tmp.Sync(); err != nil {
		return "", err
	}

	if err = tmp.Close(); err != nil {
		return "", err
	}

	return tmp.Name(), nil
}

// syncDir flushes the directory entry of a renamed file, on a best-effort
// basis, as not every platform can sync a directory.
func syncDir(dir string) {
	d, err := os.Open(filepath.Clean(dir))
	if err != nil {
		return
	}

	_ = d.Sync()
	_ = d.Close()
}
