//go:build !unix && !windows

package permission

func hasMultipleLinks(string) bool { return false }
