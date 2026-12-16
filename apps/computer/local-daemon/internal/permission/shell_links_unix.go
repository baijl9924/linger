//go:build unix

package permission

import (
	"errors"
	"os"
	"syscall"
)

// hasMultipleLinks reports whether path names an existing regular file with
// more than one hard link, which could alias a protected file or a file
// outside the workspace.
func hasMultipleLinks(path string) bool {
	info, err := os.Lstat(path)
	if err != nil {
		return !errors.Is(err, os.ErrNotExist)
	}
	if !info.Mode().IsRegular() {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	return !ok || stat.Nlink > 1
}
