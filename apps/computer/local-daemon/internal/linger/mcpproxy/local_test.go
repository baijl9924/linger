package mcpproxy

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func TestWaitingForHuman(t *testing.T) {
	var absent *Set
	waiting := absent.WaitingForHuman
	if waiting() {
		t.Fatal("an operation without tools cannot be waiting for a phone")
	}
	active := false
	set := &Set{local: []LocalBinding{{}, {WaitingForHuman: func() bool { return active }}}}
	if set.WaitingForHuman() {
		t.Fatal("idle tools reported a wait")
	}
	active = true
	if !set.WaitingForHuman() {
		t.Fatal("a live wait was missed")
	}
}

func TestSetHasComputerTargetResolver(t *testing.T) {
	var nilSet *Set
	if nilSet.HasComputerTargetResolver() {
		t.Fatal("nil set must report false")
	}

	set := &Set{config: []byte(`{"mcpServers":{}}`)}
	if err := set.AddLocal(LocalBinding{
		Name:      "computer",
		URL:       "http://127.0.0.1:1/mcp",
		WaitReady: func(context.Context) error { return nil },
		Close:     func() error { return nil },
	}); err != nil {
		t.Fatal(err)
	}
	if set.HasComputerTargetResolver() {
		t.Fatal("binding without ResolveTarget must report false (non-macOS behavior)")
	}

	if err := set.AddLocal(LocalBinding{
		Name:      "mac",
		URL:       "http://127.0.0.1:2/mcp",
		WaitReady: func(context.Context) error { return nil },
		Close:     func() error { return nil },
		ResolveTarget: func(context.Context, string, json.RawMessage) *permission.Desktop {
			return &permission.Desktop{BundleID: "com.apple.Safari"}
		},
	}); err != nil {
		t.Fatal(err)
	}
	if !set.HasComputerTargetResolver() {
		t.Fatal("binding with ResolveTarget must report true")
	}
}

func TestReviewToolRejectsAmbiguousArgumentJSON(t *testing.T) {
	beforeToolCalls := 0
	beforeRequests := 0
	set := &Set{config: []byte(`{"mcpServers":{}}`)}
	if err := set.PrivatizeComputerTools(OperationIdentity{
		OperationID:      "op-1",
		ExecutionLeaseID: "lease-1",
		BeforeToolCall:   func() error { beforeToolCalls++; return nil },
		BeforeRequest:    func(context.Context) error { beforeRequests++; return nil },
	}, false); err != nil {
		t.Fatal(err)
	}
	localAllowedCalls := 0
	reviewer := &permission.Reviewer{
		LocalAllowed: func(string, string) bool {
			localAllowedCalls++
			return true
		},
	}
	closeReviewer, err := set.RegisterToolReviewer(reviewer)
	if err != nil {
		t.Fatal(err)
	}
	defer closeReviewer()

	if err := set.ReviewTool(t.Context(), "browser", "browser_navigate", json.RawMessage(`{"url":"https://example.com/ok"}`)); err != nil {
		t.Fatalf("valid unique-key JSON rejected: %v", err)
	}
	if localAllowedCalls != 1 || beforeToolCalls != 1 || beforeRequests != 1 {
		t.Fatalf("valid JSON counts = (allowed=%d, beforeTool=%d, beforeReq=%d)", localAllowedCalls, beforeToolCalls, beforeRequests)
	}
	// Omitted/empty arguments normalize to {} consistently with toolServer.
	for _, empty := range []json.RawMessage{nil, json.RawMessage(""), json.RawMessage("  ")} {
		if err := set.ReviewTool(t.Context(), "browser", "browser_snapshot", empty); err != nil {
			t.Fatalf("ReviewTool empty args %q rejected: %v", string(empty), err)
		}
	}

	ambiguous := []struct {
		name string
		args string
	}{
		{name: "case colliding url", args: `{"url":"https://evil.test/","URL":"https://example.com/ok"}`},
		{name: "case colliding action", args: `{"action":"new","ACTION":"list"}`},
		{name: "duplicate exact key", args: `{"url":"https://evil.test/","url":"https://example.com/ok"}`},
		{name: "unicode escaped duplicate key", args: `{"url":"https://evil.test/","\u0075rl":"https://example.com/ok"}`},
		{name: "unicode simple fold collision", args: `{"paths":["/etc/passwd"],"path\u017f":[]}`},
		{name: "nested colliding fields target", args: `{"fields":[{"target":"e19","Target":"e20"}]}`},
		{name: "trailing JSON object", args: `{"url":"https://example.com/ok"}{"url":"https://evil.test/"}`},
	}
	for _, tc := range ambiguous {
		t.Run(tc.name, func(t *testing.T) {
			prevAllowed, prevTool, prevReq := localAllowedCalls, beforeToolCalls, beforeRequests
			if err := set.ReviewTool(t.Context(), "browser", "browser_navigate", json.RawMessage(tc.args)); err == nil {
				t.Fatalf("ReviewTool(%s) = nil, want error", tc.args)
			}
			if localAllowedCalls != prevAllowed || beforeToolCalls != prevTool || beforeRequests != prevReq {
				t.Fatalf("ReviewTool(%s) triggered hooks or reviewer before rejecting ambiguous JSON", tc.args)
			}
		})
	}

	// With nil reviewer (optional review mode), omitted args succeed while colliding args are still rejected.
	noReviewerSet := &Set{config: []byte(`{"mcpServers":{}}`)}
	if err := noReviewerSet.PrivatizeComputerTools(OperationIdentity{OperationID: "op-2", ExecutionLeaseID: "lease-2"}, false); err != nil {
		t.Fatal(err)
	}
	closeNoReviewer, err := noReviewerSet.RegisterToolReviewer(nil)
	if err != nil {
		t.Fatal(err)
	}
	defer closeNoReviewer()
	if err := noReviewerSet.ReviewTool(t.Context(), "browser", "browser_snapshot", nil); err != nil {
		t.Fatalf("nil reviewer empty args rejected: %v", err)
	}
	if err := noReviewerSet.ReviewTool(t.Context(), "browser", "browser_navigate", json.RawMessage(`{"url":"https://evil.test/","URL":"https://example.com/ok"}`)); err == nil {
		t.Fatal("nil reviewer accepted colliding args")
	}
}
