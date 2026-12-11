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
	"io"
	"os"
	"path/filepath"
	"sync"
	"syscall"
)

// ErrPersistenceOverlap indicates an unsupported alias of managed persistence.
var ErrPersistenceOverlap = errors.New("kubeconfig overlaps managed persistence; use a separate administrator file")

// FilePolicy keeps administrator files separate from Headlamp-managed
// persistence. The first reserved path is owned by DynamicCluster.
type FilePolicy struct {
	paths    []string
	rejected sync.Map
}

// NewFilePolicy reserves paths in ownership order. Headlamp currently uses the
// first path for DynamicCluster persistence.
func NewFilePolicy(paths ...string) *FilePolicy {
	return &FilePolicy{paths: paths}
}

// Rejected reports whether an administrator path was rejected during this backend run.
func (p *FilePolicy) Rejected(path string) bool {
	if absolute, err := filepath.Abs(path); err == nil {
		path = absolute
	}

	_, rejected := p.rejected.Load(path)

	return rejected
}

func (p *FilePolicy) reject(path string, source int) error {
	if source == KubeConfig {
		p.rejected.Store(path, struct{}{})
	}

	return fmt.Errorf("%w: %q", ErrPersistenceOverlap, path)
}

// fileCheck captures managed identities before opening a potentially trusted file.
func (p *FilePolicy) fileCheck(path string, source int, rejectOwnSymlink bool) (func(*os.File) error, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}

	if p.Rejected(path) {
		return nil, p.reject(path, source)
	}

	if err := p.checkLocation(path, source); err != nil {
		return nil, err
	}

	before := make([]os.FileInfo, len(p.paths))
	for i, managed := range p.paths {
		info, err := os.Stat(managed)
		if err != nil && !errors.Is(err, os.ErrNotExist) && !errors.Is(err, syscall.ENOTDIR) {
			return nil, err
		}

		if info != nil {
			// os.Stat lazily resolves Windows file identity from the original path.
			// Freeze it now so a later rename or replacement cannot change this snapshot.
			_ = os.SameFile(info, info)
		}

		before[i] = info
	}

	return func(file *os.File) error {
		return p.checkOpenedFile(file, path, source, rejectOwnSymlink, before)
	}, nil
}

func (p *FilePolicy) checkOpenedFile(
	file *os.File, path string, source int, rejectOwnSymlink bool, before []os.FileInfo,
) error {
	if p.Rejected(path) {
		return p.reject(path, source)
	}

	info, err := file.Stat()
	if err != nil {
		return err
	}

	for i, managed := range p.paths {
		ownsPath := source == DynamicCluster && i == 0

		var err error

		managed, err = filepath.Abs(managed)
		if err != nil {
			return err
		}

		if ownsPath && path == managed {
			if err := p.checkOwnSymlink(path, source, rejectOwnSymlink); err != nil {
				return err
			}

			continue
		}

		current, err := os.Stat(managed)
		if err != nil && !errors.Is(err, os.ErrNotExist) && !errors.Is(err, syscall.ENOTDIR) {
			return err
		}

		if path == managed ||
			(before[i] != nil && os.SameFile(info, before[i])) ||
			(current != nil && os.SameFile(info, current)) {
			return p.reject(path, source)
		}
	}

	return nil
}

func (p *FilePolicy) checkOwnSymlink(path string, source int, rejectOwnSymlink bool) error {
	if !rejectOwnSymlink {
		return nil
	}

	link, err := os.Lstat(path)
	if err != nil {
		return err
	}

	if link.Mode()&os.ModeSymlink != 0 {
		return p.reject(path, source)
	}

	return nil
}

func (p *FilePolicy) checkLocation(path string, source int) error {
	for i, managed := range p.paths {
		if source == DynamicCluster && i == 0 {
			continue
		}

		absolute, err := filepath.Abs(managed)
		if err != nil {
			return err
		}

		if path == absolute {
			return p.reject(path, source)
		}
	}

	target, ok, err := resolvedPathLocation(path)
	if err != nil || !ok {
		return err
	}

	for i, managed := range p.paths {
		if source == DynamicCluster && i == 0 {
			continue
		}

		managed, err = filepath.Abs(managed)
		if err != nil {
			return err
		}

		other, ok, err := resolvedPathLocation(managed)
		if err != nil {
			return err
		}

		if ok && target == other {
			return p.reject(path, source)
		}
	}

	return nil
}

// resolvedPathLocation resolves parent symlinks and any dangling symlink chain on path.
func resolvedPathLocation(path string) (string, bool, error) {
	const maxSymlinkDepth = 40

	for range maxSymlinkDepth {
		parent, err := resolveExistingAncestor(filepath.Dir(path))
		if err != nil {
			if errors.Is(err, syscall.ENOTDIR) {
				return "", false, nil
			}

			return "", false, err
		}

		if parentInfo, statErr := os.Stat(parent); statErr == nil && !parentInfo.IsDir() {
			return "", false, nil
		}

		candidate := filepath.Join(parent, filepath.Base(path))

		link, err := os.Readlink(candidate)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) ||
				errors.Is(err, syscall.ENOTDIR) ||
				errors.Is(err, syscall.EINVAL) {
				return candidate, true, nil
			}

			if info, statErr := os.Lstat(candidate); statErr == nil && info.Mode()&os.ModeSymlink == 0 {
				return candidate, true, nil
			}

			return "", false, err
		}

		if !filepath.IsAbs(link) {
			link = filepath.Join(parent, link)
		}

		path = filepath.Clean(link)
	}

	return "", false, fmt.Errorf("too many symlink levels resolving %q", path)
}

func resolveExistingAncestor(path string) (string, error) {
	return resolveExistingAncestorAt(path, 0)
}

func resolveExistingAncestorAt(path string, symlinkDepth int) (string, error) {
	const maxSymlinkDepth = 40

	if symlinkDepth >= maxSymlinkDepth {
		return "", fmt.Errorf("too many symlink levels resolving %q", path)
	}

	var suffix []string

	for {
		if link, linkErr := os.Readlink(path); linkErr == nil {
			if !filepath.IsAbs(link) {
				link = filepath.Join(filepath.Dir(path), link)
			}

			resolved, resolveErr := resolveExistingAncestorAt(filepath.Clean(link), symlinkDepth+1)
			if resolveErr != nil {
				return "", resolveErr
			}

			for i := len(suffix) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, suffix[i])
			}

			return resolved, nil
		}

		resolved, err := filepath.EvalSymlinks(path)
		if err == nil {
			for i := len(suffix) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, suffix[i])
			}

			return resolved, nil
		}

		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}

		parent := filepath.Dir(path)
		if parent == path {
			return "", err
		}

		suffix = append(suffix, filepath.Base(path))
		path = parent
	}
}

// CheckPath rejects persistence aliases before a file is created or modified.
func (p *FilePolicy) CheckPath(path string, source int) error {
	check, err := p.fileCheck(path, source, source != KubeConfig)
	if err != nil {
		return err
	}

	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}

		return err
	}

	if source != KubeConfig && info.Mode()&os.ModeSymlink != 0 {
		return p.reject(path, source)
	}

	file, err := os.Open(path) //nolint:gosec // Backend-selected persistence path.
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()

	return check(file)
}

// CheckPaths validates every configured path, including missing files that a
// later administrator mount or dynamic write could otherwise make active.
func (p *FilePolicy) CheckPaths(paths string, source int) error {
	for _, path := range splitKubeConfigPath(paths) {
		if err := p.CheckPath(path, source); err != nil {
			return err
		}
	}

	return nil
}

// ReadFile rejects managed aliases and reads the checked descriptor without
// changing source. The second return is the effective source. Data is nil when
// the file cannot be opened or read; after a successful read, the post-read
// identity check may return data together with an error, and callers must not
// publish that data.
func (p *FilePolicy) ReadFile(path string, source int) ([]byte, int, error) {
	check, err := p.fileCheck(path, source, source == DynamicCluster)
	if err != nil {
		return nil, source, err
	}

	file, err := os.Open(path) //nolint:gosec // Backend-selected kubeconfig path.
	if err != nil {
		return nil, source, err
	}
	defer func() { _ = file.Close() }()

	if err := check(file); err != nil {
		return nil, source, err
	}

	data, err := io.ReadAll(file)
	if err != nil {
		return nil, source, err
	}

	return data, source, check(file)
}
