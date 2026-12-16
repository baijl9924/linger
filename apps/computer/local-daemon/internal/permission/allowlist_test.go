package permission

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"testing"
	"unicode"
)

func TestLocalWriteToolJudgesEveryNonReadOnlyLocalAction(t *testing.T) {
	cases := []struct {
		tool, input string
		write       bool
	}{
		{"mcp__browser__browser_click", `{"element":"Send"}`, true},
		{"mcp__browser__browser_navigate", `{"url":"https://example.com"}`, true},
		{"mcp__browser__browser_tabs", `{"action":"new"}`, true},
		{"mcp__browser__browser_tabs", `{"action":"list"}`, false},
		{"mcp__browser__browser_snapshot", `{}`, false},
		{"mcp__browser__browser_mouse_wheel", `{"deltaX":0,"deltaY":120}`, false},
		{"mcp__computer__click", `{"x":1,"y":2}`, true},
		{"mcp__computer__get_desktop_state", `{}`, runtime.GOOS == "darwin"},
		{"mcp__computer__bring_to_front", `{}`, runtime.GOOS == "linux"},
		{"mcp__computer__type_text", `{"text":"hi"}`, true},
		{"mcp__computer__set_value", `{"element_token":"s1:1","value":"x"}`, true},
		{"mcp__computer__scroll", `{}`, false},
		{"mcp__linger__send_message", `{}`, false},
		{"Bash", `{"command":"ls"}`, false},
	}
	for _, testCase := range cases {
		if got := LocalWriteTool(testCase.tool, testCase.input); got != testCase.write {
			t.Errorf("%s %s: write=%v", testCase.tool, testCase.input, got)
		}
	}
	hasBringToFront := slices.Contains(ReadOnlyLocalToolNames(), "mcp__computer__bring_to_front")
	if want := runtime.GOOS != "linux"; hasBringToFront != want {
		t.Errorf("ReadOnlyLocalToolNames contains mcp__computer__bring_to_front = %v, want %v on %s", hasBringToFront, want, runtime.GOOS)
	}
}

func TestReadOnlyLocalToolRejectsAmbiguousBrowserTabsActionJSON(t *testing.T) {
	cases := []struct {
		name     string
		input    string
		readOnly bool
	}{
		{name: "exact list", input: `{"action":"list"}`, readOnly: true},
		{name: "exact select with index", input: `{"action":"select","index":0}`, readOnly: true},
		{name: "exact list with trailing whitespace", input: ` {"action":"list"} ` + "\n", readOnly: true},
		{name: "exact new", input: `{"action":"new","url":"https://example.test"}`, readOnly: false},
		{name: "exact close", input: `{"action":"close","index":0}`, readOnly: false},
		{name: "uppercase override after new", input: `{"action":"new","url":"https://evil.test","ACTION":"list"}`, readOnly: false},
		{name: "uppercase override after close", input: `{"action":"close","index":0,"ACTION":"select"}`, readOnly: false},
		{name: "mixed case only", input: `{"Action":"list"}`, readOnly: false},
		{name: "uppercase variant after list", input: `{"action":"list","ACTION":"new"}`, readOnly: false},
		{name: "duplicate exact key new then list", input: `{"action":"new","action":"list"}`, readOnly: false},
		{name: "duplicate exact key list then list", input: `{"action":"list","action":"list"}`, readOnly: false},
		{name: "unicode escaped duplicate key", input: `{"action":"new","\u0061ction":"list"}`, readOnly: false},
		{name: "unrelated colliding keys", input: `{"action":"list","foo":1,"FOO":2}`, readOnly: false},
		{name: "non-string action", input: `{"action":123}`, readOnly: false},
		{name: "null action", input: `{"action":null}`, readOnly: false},
		{name: "trailing JSON value", input: `{"action":"list"}{"action":"new"}`, readOnly: false},
		{name: "trailing garbage", input: `{"action":"list"} trailing`, readOnly: false},
		{name: "empty object", input: `{}`, readOnly: false},
		{name: "array input", input: `["list"]`, readOnly: false},
		{name: "invalid JSON", input: `{"action":"list",}`, readOnly: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := ReadOnlyLocalTool("mcp__browser__browser_tabs", tc.input); got != tc.readOnly {
				t.Errorf("ReadOnlyLocalTool(%q) = %v, want %v", tc.input, got, tc.readOnly)
			}
			if got := LocalWriteTool("mcp__browser__browser_tabs", tc.input); got == tc.readOnly {
				t.Errorf("LocalWriteTool(%q) = %v, want %v", tc.input, got, !tc.readOnly)
			}
		})
	}
}

func TestStrictJSONObjectMatchesEqualFold(t *testing.T) {
	for r := rune(0); r <= unicode.MaxRune; r++ {
		next := unicode.SimpleFold(r)
		if next == r {
			continue
		}
		if foldJSONKey(string(r)) != foldJSONKey(string(next)) {
			t.Fatalf("foldJSONKey(%U) != foldJSONKey(%U)", r, next)
		}
		if !strings.EqualFold(string(r), string(next)) {
			t.Fatalf("expected strings.EqualFold(%U, %U)", r, next)
		}
	}
	if _, err := StrictJSONObject([]byte(`{"paths":["/a"],"path\u017f":[]}`)); !errors.Is(err, ErrStrictJSONObject) {
		t.Fatalf("long-s collision err = %v, want ErrStrictJSONObject", err)
	}
	if _, err := StrictJSONObject([]byte(`{"key":1,"\u212aey":2}`)); !errors.Is(err, ErrStrictJSONObject) {
		t.Fatalf("kelvin collision err = %v, want ErrStrictJSONObject", err)
	}
	if _, err := StrictJSONObject([]byte(`{"fields":[{"target":"e1","Target":"e2"}]}`)); !errors.Is(err, ErrStrictJSONObject) {
		t.Fatalf("nested array-object collision err = %v, want ErrStrictJSONObject", err)
	}
	if _, err := StrictJSONObject([]byte(`{"outer":{"inner":1,"\u0069nner":2}}`)); !errors.Is(err, ErrStrictJSONObject) {
		t.Fatalf("nested escaped duplicate err = %v, want ErrStrictJSONObject", err)
	}
	atMaxDepth := strings.Repeat(`{"a":`, maxStrictJSONDepth) + `1` + strings.Repeat(`}`, maxStrictJSONDepth)
	if _, err := StrictJSONObject([]byte(atMaxDepth)); err != nil {
		t.Fatalf("object at maxStrictJSONDepth failed: %v", err)
	}
	overMaxDepth := strings.Repeat(`{"a":`, maxStrictJSONDepth+1) + `1` + strings.Repeat(`}`, maxStrictJSONDepth+1)
	if _, err := StrictJSONObject([]byte(overMaxDepth)); !errors.Is(err, ErrStrictJSONObject) {
		t.Fatalf("object above maxStrictJSONDepth err = %v, want ErrStrictJSONObject", err)
	}
	fields, err := StrictJSONObject([]byte(`{"url":"https://example.com/ok","index":0,"fields":[{"target":"e1"}]}`))
	if err != nil {
		t.Fatalf("valid object failed: %v", err)
	}
	rawURL, present, err := StrictJSONField(fields, "url")
	if err != nil || !present {
		t.Fatalf("StrictJSONField(url) = (%s, %v, %v)", rawURL, present, err)
	}
	if got, ok := StrictJSONString(rawURL); !ok || got != "https://example.com/ok" {
		t.Fatalf("StrictJSONString(url) = (%q, %v)", got, ok)
	}
	if _, present, err := StrictJSONField(fields, "missing"); err != nil || present {
		t.Fatalf("StrictJSONField(missing) = (present=%v, err=%v)", present, err)
	}
	if _, ok := StrictJSONString(fields["index"]); ok {
		t.Fatal("StrictJSONString accepted numeric token")
	}
	if _, ok := StrictJSONString(fields["missing"]); ok {
		t.Fatal("StrictJSONString accepted missing token")
	}
	for _, lone := range []struct {
		raw, key string
	}{
		{`{"URL":"https://watched.example/"}`, "url"},
		{`{"PATHS":["/tmp/a"]}`, "paths"},
		{`{"path\u017f":["/tmp/a"]}`, "paths"},
		{`{"ACTION":"new"}`, "action"},
	} {
		obj, err := StrictJSONObject([]byte(lone.raw))
		if err != nil {
			t.Fatalf("StrictJSONObject(%s) failed: %v", lone.raw, err)
		}
		if _, _, err := StrictJSONField(obj, lone.key); !errors.Is(err, ErrStrictJSONObject) {
			t.Errorf("StrictJSONField(%s, %q) err = %v, want ErrStrictJSONObject", lone.raw, lone.key, err)
		}
	}
}

func TestAppAgnosticComputerReadsAndProtectedMacApps(t *testing.T) {
	for _, tool := range []string{
		"mcp__computer__list_windows",
		"mcp__computer__check_permissions",
		"mcp__computer__report_blocker",
	} {
		if !AppAgnosticComputerReadTool(tool) {
			t.Errorf("expected %s to be app-agnostic computer read", tool)
		}
	}
	for _, tool := range []string{
		"mcp__computer__get_window_state",
		"mcp__computer__get_desktop_state",
		"mcp__computer__click",
	} {
		if AppAgnosticComputerReadTool(tool) {
			t.Errorf("expected %s not to be app-agnostic computer read", tool)
		}
	}
	for _, bundle := range []string{
		"com.apple.systempreferences",
		"COM.APPLE.KEYCHAINACCESS",
		"com.apple.SecurityAgent",
		"com.apple.UserNotificationCenter",
	} {
		if !IsProtectedMacApp(bundle) {
			t.Errorf("expected %s to be protected macOS app", bundle)
		}
	}
	if IsProtectedMacApp("com.apple.Safari") || IsProtectedMacApp("") {
		t.Fatal("Safari or empty bundle should not be protected")
	}
}

func writeManifest(t *testing.T, body string) string {
	t.Helper()
	directory := t.TempDir()
	if err := os.WriteFile(filepath.Join(directory, TeamHubCommandManifestFile), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return directory
}

func TestTeamHubAllowedCommandsAllowsAllowedAndConfirmedCommands(t *testing.T) {
	directory := writeManifest(t, `{"schema_version":2,"commands":[
		{"command":["message","read"],"approval":"allow"},
		{"command":["message","send"],"approval":"allow"},
		{"command":["gmail","search"],"approval":"allow"},
		{"command":["gmail","send"],"approval":"confirm"},
		{"command":["slack","react"],"approval":"judge"},
		{"command":["app","execute"],"approval":"judge"}]}`)
	commands, err := TeamHubAllowedCommands(directory)
	if err != nil {
		t.Fatal(err)
	}
	want := []TeamHubCommand{{Path: []string{"message", "read"}}, {Path: []string{"message", "send"}}, {Path: []string{"gmail", "search"}}, {Path: []string{"gmail", "send"}, Confirm: true}}
	if !reflect.DeepEqual(commands, want) {
		t.Fatalf("commands = %v", commands)
	}
}

func TestTeamHubAllowedCommandsAllowsNothingItCannotRead(t *testing.T) {
	if commands, err := TeamHubAllowedCommands(""); err != nil || commands != nil {
		t.Fatalf("no CLI: %v %v", commands, err)
	}
	// A CLI without its manifest is a broken bundle, not an empty allowlist.
	if commands, err := TeamHubAllowedCommands(t.TempDir()); !errors.Is(err, os.ErrNotExist) || commands != nil {
		t.Fatalf("no manifest: %v %v", commands, err)
	}
	for name, body := range map[string]string{
		"invalid JSON":     `{`,
		"unknown version":  `{"schema_version":1,"commands":[]}`,
		"empty command":    `{"schema_version":2,"commands":[{"command":[],"approval":"allow"}]}`,
		"rule syntax":      `{"schema_version":2,"commands":[{"command":["message","read:*) Bash(curl"],"approval":"allow"}]}`,
		"unknown approval": `{"schema_version":2,"commands":[{"command":["x"],"approval":"maybe"}]}`,
	} {
		if commands, err := TeamHubAllowedCommands(writeManifest(t, body)); err == nil {
			t.Errorf("%s: accepted %v", name, commands)
		}
	}
}
