// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0

package main

import "testing"

// 只有设备接口能过，面板和绕路的写法一律不过。/ Only the device API passes; the panel and roundabout paths do not.
func TestAllowed(t *testing.T) {
	for p, want := range map[string]bool{
		"/healthz":              true,
		"/v1/catalog":           true,
		"/v1/apps/x.posts/call": true,
		"/v1/":                  true,
		"/v1":                   false,
		"/":                     false,
		"/panel/":               false,
		"/panel/api/tunnel":     false,
		"/v1/../panel/":         false,
		"/v1/..":                false,
		"/v1//panel":            false,
		"/v1/./catalog":         false,
		"/healthz/":             false,
		"/HEALTHZ":              false,
	} {
		if got := allowed(p); got != want {
			t.Errorf("allowed(%q) = %v, want %v", p, got, want)
		}
	}
}
