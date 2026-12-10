//go:build darwin && cgo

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

/*
#include <errno.h>
#include <stdlib.h>
#include <sys/acl.h>

static int headlamp_get_acl(const char *path, char **text) {
	acl_t acl = acl_get_file(path, ACL_TYPE_EXTENDED);
	if (acl == NULL) {
		if (errno == ENOENT || errno == ENOATTR) {
			return 0;
		}
		return -errno;
	}

	ssize_t length = 0;
	*text = acl_to_text(acl, &length);
	int saved_errno = errno;
	acl_free(acl);
	if (*text == NULL) {
		return -saved_errno;
	}
	return 1;
}

static int headlamp_set_acl(const char *path, const char *text) {
	acl_t acl;
	if (text == NULL) {
		acl = acl_init(1);
	} else {
		acl = acl_from_text(text);
	}
	if (acl == NULL) {
		return -errno;
	}

	if (acl_set_file(path, ACL_TYPE_EXTENDED, acl) != 0) {
		int saved_errno = errno;
		acl_free(acl);
		return -saved_errno;
	}
	acl_free(acl);
	return 0;
}
*/
import "C"

import (
	"fmt"
	"unsafe"
)

func captureDarwinACL(path string) ([]byte, error) {
	name := C.CString(path)
	defer C.free(unsafe.Pointer(name))

	var text *C.char
	result := C.headlamp_get_acl(name, &text)
	if result == 0 {
		return nil, nil
	}

	if result < 0 {
		return nil, fmt.Errorf("reading kubeconfig Darwin ACL: errno %d", -int(result))
	}

	defer C.free(unsafe.Pointer(text))

	return []byte(C.GoString(text)), nil
}

func applyDarwinACL(path string, text []byte) error {
	name := C.CString(path)
	defer C.free(unsafe.Pointer(name))

	var value *C.char
	if len(text) > 0 {
		value = C.CString(string(text))
		defer C.free(unsafe.Pointer(value))
	}

	if result := C.headlamp_set_acl(name, value); result != 0 {
		return fmt.Errorf("preserving kubeconfig Darwin ACL: errno %d", -int(result))
	}

	return nil
}
