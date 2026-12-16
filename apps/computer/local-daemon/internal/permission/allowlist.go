package permission

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"unicode"
	"unicode/utf8"
)

// readOnlyLocalTools are the Daemon's own browser and desktop tools whose
// effect stays on this screen: reading it, or moving the pointer, scrolling,
// hovering, going back a page, and arranging windows. Clicking, typing, keys,
// dragging, navigation to a new address, uploads, and dialogs are judged.
// report_blocker stops the task's own input to the
// Computer's own browser, and rate_limited also cools the site down there for
// every task on this Computer.
var readOnlyLocalTools = map[string]bool{
	"mcp__browser__browser_snapshot":         true,
	"mcp__browser__browser_take_screenshot":  true,
	"mcp__browser__browser_console_messages": true,
	"mcp__browser__browser_network_requests": true,
	"mcp__browser__browser_wait_for":         true,
	"mcp__browser__browser_hover":            true,
	"mcp__browser__browser_mouse_wheel":      true,
	"mcp__browser__browser_resize":           true,
	"mcp__browser__browser_navigate_back":    true,
	"mcp__computer__list_windows":            true,
	"mcp__computer__get_window_state":        true,
	"mcp__computer__clipboard_read":          true,
	"mcp__computer__scroll":                  true,
	"mcp__computer__move_cursor":             true,
	"mcp__computer__bring_to_front":          true,
	"mcp__computer__set_window_frame":        true,
	"mcp__computer__check_permissions":       true,
	"mcp__computer__report_blocker":          true,
}

// appAgnosticComputerReadTools are computer tools that inspect no specific
// application's window contents and always run without per-app approval.
var appAgnosticComputerReadTools = map[string]bool{
	"mcp__computer__list_windows":      true,
	"mcp__computer__check_permissions": true,
	"mcp__computer__report_blocker":    true,
}

// AppAgnosticComputerReadTool reports whether tool is an app-agnostic desktop
// read that needs no per-app grant.
func AppAgnosticComputerReadTool(tool string) bool {
	return appAgnosticComputerReadTools[tool]
}

// ProtectedMacAppBundleIDs are macOS privacy/security system applications that
// Agents are never permitted to inspect or control.
var ProtectedMacAppBundleIDs = map[string]bool{
	"com.apple.systempreferences":      true,
	"com.apple.keychainaccess":         true,
	"com.apple.SecurityAgent":          true,
	"com.apple.UserNotificationCenter": true,
}

// IsProtectedMacApp reports whether bundleID belongs to a hard-denied macOS
// privacy or security system app (matched case-insensitively).
func IsProtectedMacApp(bundleID string) bool {
	bundleID = strings.TrimSpace(bundleID)
	if bundleID == "" {
		return false
	}
	if ProtectedMacAppBundleIDs[bundleID] {
		return true
	}
	for protected := range ProtectedMacAppBundleIDs {
		if strings.EqualFold(protected, bundleID) {
			return true
		}
	}
	return false
}

// ReadOnlyLocalToolNames lists the names in readOnlyLocalTools, for adapters
// that declare them to their Runtime and for tests that keep the list in step
// with the local tool catalog.
func ReadOnlyLocalToolNames() []string {
	names := make([]string, 0, len(readOnlyLocalTools)+1)
	for name := range readOnlyLocalTools {
		if name == "mcp__computer__bring_to_front" && runtime.GOOS == "linux" {
			continue
		}
		names = append(names, name)
	}
	if runtime.GOOS != "darwin" {
		names = append(names, "mcp__computer__get_desktop_state")
	}
	return names
}

// ReadOnlyLocalTool reports whether the call is one of the Daemon's own
// read-only local tools. input is the tool input as JSON.
func ReadOnlyLocalTool(tool, input string) bool {
	if tool == "mcp__computer__bring_to_front" && runtime.GOOS == "linux" {
		return false
	}
	if readOnlyLocalTools[tool] {
		return true
	}
	if tool == "mcp__computer__get_desktop_state" {
		return runtime.GOOS != "darwin"
	}
	if tool == "mcp__browser__browser_tabs" {
		// Listing tabs and switching to an open one change nothing; opening
		// and closing tabs are judged.
		return readOnlyBrowserTabsInput(input)
	}
	return false
}

// ErrStrictJSONObject reports that a JSON argument payload is not a single
// object with unique case-folded keys at every nesting level.
var ErrStrictJSONObject = errors.New("JSON object has invalid syntax or colliding keys")

const maxStrictJSONDepth = 64

// StrictJSONObject decodes a single JSON object up to io.EOF into its exact
// top-level keys, rejecting non-objects, trailing tokens, excessive nesting,
// and duplicate or case-colliding keys (under Unicode simple case folding,
// matching encoding/json struct lookup) in the root object and any nested
// objects or arrays. This prevents Go policy and evidence checks from
// disagreeing with case-sensitive downstream JSON parsers.
func StrictJSONObject(raw []byte) (map[string]json.RawMessage, error) {
	return decodeStrictJSONObject(raw, 0)
}

func decodeStrictJSONObject(raw []byte, depth int) (map[string]json.RawMessage, error) {
	if depth > maxStrictJSONDepth {
		return nil, ErrStrictJSONObject
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	token, err := dec.Token()
	if err != nil || token != json.Delim('{') {
		return nil, ErrStrictJSONObject
	}
	fields := make(map[string]json.RawMessage)
	seenFolded := make(map[string]struct{})
	for dec.More() {
		keyToken, err := dec.Token()
		if err != nil {
			return nil, ErrStrictJSONObject
		}
		key, ok := keyToken.(string)
		if !ok {
			return nil, ErrStrictJSONObject
		}
		folded := foldJSONKey(key)
		if _, exists := seenFolded[folded]; exists {
			return nil, ErrStrictJSONObject
		}
		var value json.RawMessage
		if err := dec.Decode(&value); err != nil {
			return nil, ErrStrictJSONObject
		}
		if err := validateStrictJSONValue(value, depth+1); err != nil {
			return nil, err
		}
		seenFolded[folded] = struct{}{}
		fields[key] = value
	}
	endToken, err := dec.Token()
	if err != nil || endToken != json.Delim('}') {
		return nil, ErrStrictJSONObject
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, ErrStrictJSONObject
	}
	return fields, nil
}

func validateStrictJSONValue(raw []byte, depth int) error {
	if depth > maxStrictJSONDepth {
		return ErrStrictJSONObject
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return ErrStrictJSONObject
	}
	switch trimmed[0] {
	case '{':
		_, err := decodeStrictJSONObject(trimmed, depth)
		return err
	case '[':
		dec := json.NewDecoder(bytes.NewReader(trimmed))
		token, err := dec.Token()
		if err != nil || token != json.Delim('[') {
			return ErrStrictJSONObject
		}
		for dec.More() {
			var elem json.RawMessage
			if err := dec.Decode(&elem); err != nil {
				return ErrStrictJSONObject
			}
			if err := validateStrictJSONValue(elem, depth+1); err != nil {
				return err
			}
		}
		endToken, err := dec.Token()
		if err != nil || endToken != json.Delim(']') {
			return ErrStrictJSONObject
		}
		if _, err := dec.Token(); !errors.Is(err, io.EOF) {
			return ErrStrictJSONObject
		}
		return nil
	default:
		return nil
	}
}

// StrictJSONField looks up exact key in a strict JSON object map, reporting
// whether it is present and returning ErrStrictJSONObject if any key in fields
// matches key under Unicode simple case folding with a noncanonical spelling
// (such as "URL" when looking up "url").
func StrictJSONField(fields map[string]json.RawMessage, key string) (json.RawMessage, bool, error) {
	if raw, ok := fields[key]; ok {
		return raw, true, nil
	}
	want := foldJSONKey(key)
	for existing := range fields {
		if foldJSONKey(existing) == want {
			return nil, false, ErrStrictJSONObject
		}
	}
	return nil, false, nil
}

// StrictJSONString decodes a JSON string token, rejecting missing, null, and
// non-string values.
func StrictJSONString(raw json.RawMessage) (string, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '"' {
		return "", false
	}
	var value string
	if json.Unmarshal(trimmed, &value) != nil {
		return "", false
	}
	return value, true
}

// foldJSONKey maps each rune to the minimum rune in its unicode.SimpleFold
// cycle so foldJSONKey(a) == foldJSONKey(b) matches strings.EqualFold(a, b)
// in linear time.
func foldJSONKey(key string) string {
	var b strings.Builder
	b.Grow(len(key))
	for _, r := range key {
		if r < utf8.RuneSelf {
			if r >= 'a' && r <= 'z' {
				r -= 'a' - 'A'
			}
			b.WriteRune(r)
			continue
		}
		minR := r
		for next := unicode.SimpleFold(r); next != r; next = unicode.SimpleFold(next) {
			if next < minR {
				minR = next
			}
		}
		b.WriteRune(minR)
	}
	return b.String()
}

func readOnlyBrowserTabsInput(input string) bool {
	fields, err := StrictJSONObject([]byte(input))
	if err != nil {
		return false
	}
	action, ok := StrictJSONString(fields["action"])
	return ok && (action == "list" || action == "select")
}

// LocalWriteTool reports whether the call is a browser or desktop action
// that is not read-only. Adapters route these to the review even if a
// Runtime rule would otherwise allow them.
func LocalWriteTool(tool, input string) bool {
	return (strings.HasPrefix(tool, "mcp__browser__") || strings.HasPrefix(tool, "mcp__computer__")) && !ReadOnlyLocalTool(tool, input)
}

// TeamHubCommandManifestFile is written beside the bundled TeamHub CLI by the
// CLI build. It is host metadata, not a CLI command.
const TeamHubCommandManifestFile = "teamhub-commands.json"

var commandPart = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`)

// TeamHubCommand is a TeamHub CLI command path that runs without review.
type TeamHubCommand struct {
	Path []string
	// Confirm marks a command whose write waits for the sponsor's TeamHub
	// confirmation card when it needs approval.
	Confirm bool
}

// TeamHubAllowedCommands returns the TeamHub CLI command paths that run
// without review: the manifest's "allow" commands (reads, TeamHub's own
// collaboration writes, and connector writes nobody else sees) and its
// "confirm" commands, whose write waits for the sponsor's TeamHub
// confirmation card when it needs approval (connector writes, including the
// generic app execute tool, and Agent creation and changes). Any remaining
// "judge" commands are reviewed. A missing or invalid manifest returns no
// commands, so every TeamHub command is judged instead of guessed.
func TeamHubAllowedCommands(cliDirectory string) ([]TeamHubCommand, error) {
	if cliDirectory == "" {
		return nil, nil
	}
	// A bundled CLI always ships its manifest. Missing it would silently send
	// every TeamHub command to review, so it is an error.
	raw, err := os.ReadFile(filepath.Join(cliDirectory, TeamHubCommandManifestFile))
	if err != nil {
		return nil, err
	}
	var manifest struct {
		SchemaVersion int `json:"schema_version"`
		Commands      []struct {
			Command  []string `json:"command"`
			Approval string   `json:"approval"`
		} `json:"commands"`
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return nil, err
	}
	if manifest.SchemaVersion != 2 {
		return nil, errors.New("unsupported TeamHub command manifest version")
	}
	var allowed []TeamHubCommand
	for _, entry := range manifest.Commands {
		if len(entry.Command) == 0 {
			return nil, errors.New("TeamHub command manifest has an empty command")
		}
		for _, part := range entry.Command {
			if !commandPart.MatchString(part) {
				return nil, errors.New("TeamHub command manifest has an invalid command")
			}
		}
		switch entry.Approval {
		case "allow", "confirm":
			allowed = append(allowed, TeamHubCommand{Path: entry.Command, Confirm: entry.Approval == "confirm"})
		case "judge":
		default:
			return nil, errors.New("TeamHub command manifest has an unknown approval")
		}
	}
	return allowed, nil
}
