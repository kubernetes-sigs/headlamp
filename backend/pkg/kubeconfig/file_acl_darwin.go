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

// headlamp_get_acl serializes the file descriptor's ACL into newly allocated text.
// It returns 1 when an ACL is captured, 0 when absent, or a negative errno.
static int headlamp_get_acl(int fd, char **text) {
	acl_t acl = acl_get_fd(fd);
	if (acl == NULL) {
		if (errno == ENOENT || errno == ENOATTR || errno == ENOTSUP || errno == EOPNOTSUPP) {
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

// headlamp_set_acl applies serialized text, or clears the ACL when text is NULL.
// It returns zero on success or a negative errno on failure.
static int headlamp_set_acl(int fd, const char *text) {
	acl_t acl;
	if (text == NULL) {
		acl = acl_init(1);
	} else {
		acl = acl_from_text(text);
	}
	if (acl == NULL) {
		if (text == NULL && (errno == ENOTSUP || errno == EOPNOTSUPP)) {
			return 0;
		}
		return -errno;
	}

	if (acl_set_fd(fd, acl) != 0) {
		int saved_errno = errno;
		acl_free(acl);
		if (text == NULL && (saved_errno == ENOTSUP || saved_errno == EOPNOTSUPP)) {
			return 0;
		}
		return -saved_errno;
	}
	acl_free(acl);
	return 0;
}
*/
import "C"

import (
	"fmt"
	"os"
	"unsafe"
)

// captureDarwinACLFromFile returns file's serialized ACL, nil for no ACL, or an OS error.
func captureDarwinACLFromFile(file *os.File) ([]byte, error) {
	var text *C.char
	result := C.headlamp_get_acl(C.int(file.Fd()), &text)
	if result == 0 {
		return nil, nil
	}

	if result < 0 {
		return nil, fmt.Errorf("reading kubeconfig Darwin ACL: errno %d", -int(result))
	}

	defer C.free(unsafe.Pointer(text))

	return []byte(C.GoString(text)), nil
}

// applyDarwinACLFromFile applies text to file, clears an empty ACL, and returns any OS error.
func applyDarwinACLFromFile(file *os.File, text []byte) error {
	var value *C.char
	if len(text) > 0 {
		value = C.CString(string(text))
		defer C.free(unsafe.Pointer(value))
	}

	if result := C.headlamp_set_acl(C.int(file.Fd()), value); result != 0 {
		return fmt.Errorf("preserving kubeconfig Darwin ACL: errno %d", -int(result))
	}

	return nil
}
