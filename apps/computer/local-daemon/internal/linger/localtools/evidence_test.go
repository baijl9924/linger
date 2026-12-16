package localtools

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func cuaRead(t *testing.T, text string, structured map[string]string) json.RawMessage {
	t.Helper()
	encoded, err := json.Marshal(map[string]any{"content": []any{map[string]string{"type": "text", "text": text}}, "structuredContent": structured})
	if err != nil {
		t.Fatal(err)
	}
	return encoded
}

func TestWindowReadsNameTheRowATokenPointsAt(t *testing.T) {
	var reads windowReads
	reads.observe(cuaRead(t, "window_id=9 pid=42 size=800x600 elements=4 snapshot_id=s1\nelement_token for row [N] = s1:N\n- [0] AXWindow \"Inbox\"\n  - [1] AXTabGroup\n    - [2] AXRadioButton \"Drafts\" [id=drafts]\n    - [3] AXButton \"Send\" = \"\" (Sends the mail) [actions=[press]]\n    - [4] AXButton (Close tab)",
		map[string]string{"snapshot_id": "s1"}))
	for token, want := range map[string]permission.DesktopTarget{
		"s1:2": {Role: "AXRadioButton", Name: "Drafts"},
		"s1:3": {Role: "AXButton", Name: "Send"},
		"s1:4": {Role: "AXButton", Name: "Close tab"},
	} {
		key, row, ok := reads.row(token)
		role, name := rowTarget(row)
		if !ok || key != (windowKey{pid: 42, window: 9}) || role != want.Role || name != want.Name {
			t.Errorf("%s: %v %q %q %q", token, ok, row, role, name)
		}
	}
	// A read since s1 shifts rows after an inserted one; s1's tokens are stale.
	reads.observe(cuaRead(t, "window_id=9 pid=42 snapshot_id=s2\nsince s1: 1 added, 1 changed, 1 removed.\n+ [2] AXRadioButton \"Sent\"\n~ [4] AXButton \"Send now\"\n- [4] AXButton (Close tab)\nreindexed: [2-3] -> [3-4]",
		map[string]string{"snapshot_id": "s2", "since": "s1", "since_status": "diff"}))
	if _, _, ok := reads.row("s1:3"); ok {
		t.Fatal("a token from the replaced snapshot resolved")
	}
	for token, want := range map[string]string{"s2:1": "AXTabGroup", "s2:2": `AXRadioButton "Sent"`, "s2:3": `AXRadioButton "Drafts" [id=drafts]`, "s2:4": `AXButton "Send now"`} {
		if _, row, ok := reads.row(token); !ok || row != want {
			t.Errorf("%s: %v %q", token, ok, row)
		}
	}
	reads.observe(cuaRead(t, "window_id=9 pid=42 snapshot_id=s3\nno change since s2.", map[string]string{"snapshot_id": "s3", "since": "s2", "since_status": "no_change"}))
	if _, row, ok := reads.row("s3:2"); !ok || row != `AXRadioButton "Sent"` {
		t.Fatalf("no change: %v %q", ok, row)
	}
	// Unlisted shifts leave the rows unknown rather than misnumbered.
	reads.observe(cuaRead(t, "window_id=9 pid=42 snapshot_id=s4\nreindexed: more shifted ranges not listed; pass full_output or omit since for a fresh index.", map[string]string{"snapshot_id": "s4", "since": "s3", "since_status": "diff"}))
	if _, _, ok := reads.row("s4:2"); ok {
		t.Fatal("rows resolved after unlisted shifts")
	}
}

func TestBrowserPagesNameTheElementAReferencePointsAt(t *testing.T) {
	var pages browserPages
	result, _ := json.Marshal(map[string]any{"content": []any{map[string]string{"type": "text", "text": "### Page\n- Page URL: https://git.example.com/merge_requests/7\n- Page Title: Fix login · GitLab\n### Snapshot\n```yaml\n- main [ref=e2]:\n  - button \"Merge\" [ref=e19] [cursor=pointer]\n  - textbox \"Comment \\\"draft\\\"\" [disabled] [ref=e20]\n```"}}})
	pages.observe(result)
	if url, title := pages.current(); url != "https://git.example.com/merge_requests/7" || title != "Fix login · GitLab" {
		t.Fatalf("page: %q %q", url, title)
	}
	for ref, want := range map[string][2]string{"e19": {"button", "Merge"}, "e20": {"textbox", `Comment "draft"`}, "e2": {"main", ""}} {
		if role, name, ok := pages.element(ref); !ok || role != want[0] || name != want[1] {
			t.Errorf("%s: %v %q %q", ref, ok, role, name)
		}
	}
}

func TestBrowserNavigationFollowsTheLinksAndSiteOfTheCurrentPage(t *testing.T) {
	var pages browserPages
	snapshot := func(page, links string) {
		result, _ := json.Marshal(map[string]any{"content": []any{map[string]string{"type": "text", "text": "### Page\n- Page URL: " + page + "\n### Snapshot\n```yaml\n" + links + "```"}}})
		pages.observe(result)
	}
	snapshot("https://docs.example.com/guide/start", "- link \"Next\" [ref=e4] [cursor=pointer]:\n  - /url: ../api#top\n- link \"Paper\" [ref=e5]:\n  - /url: \"https://arxiv.org/abs/1234: v2\"\n- link \"Page\" [ref=e6]:\n  - /url: https://other.org/x\n")
	// A snapshot of only what changed adds its links to the page's.
	snapshot("https://docs.example.com/guide/start", "- link \"Later\" [ref=e7]:\n  - /url: https://later.net/\n")
	for address, want := range map[string]bool{
		"https://docs.example.com/api":          true,
		"https://docs.example.com/api#usage":    true,
		"https://arxiv.org/abs/1234: v2":        true,
		"https://other.org/x":                   true,
		"https://later.net/":                    true,
		"https://www.example.com/pricing":       true,
		"http://example.com/":                   true,
		"https://other.org/y":                   false,
		"https://example.com.evil.io/":          false,
		"https://user:secret@docs.example.com/": false,
		"file:///etc/passwd":                    false,
		"javascript:alert(1)":                   false,
		"docs.example.com/api":                  false,
	} {
		if got := pages.followsPage(address); got != want {
			t.Errorf("%s: %v", address, got)
		}
	}
	// A new page forgets the old page's links.
	snapshot("https://news.site.io/", "")
	if pages.followsPage("https://other.org/x") {
		t.Error("a link of the earlier page was still followed")
	}
	// Sites on a public suffix, IP addresses, and localhost match only
	// themselves.
	for page, target := range map[string]string{
		"https://alice.github.io/": "https://mallory.github.io/",
		"http://10.0.0.5:8080/":    "http://10.0.0.6:8080/",
		"http://localhost:3000/":   "http://localhost:4000/",
	} {
		snapshot(page, "")
		if pages.followsPage(target) {
			t.Errorf("%s followed to %s", page, target)
		}
	}
	snapshot("http://localhost:3000/a", "")
	if !pages.followsPage("http://localhost:3000/b") {
		t.Error("the same local server was not followed")
	}
	var blank browserPages
	if blank.followsPage("https://example.com/") {
		t.Error("followed with no page")
	}
}

func TestScreenshotEvidenceIsAJPEGWithItsSize(t *testing.T) {
	picture := image.NewRGBA(image.Rect(0, 0, 40, 30))
	picture.Set(3, 4, color.RGBA{R: 255, A: 255})
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, picture); err != nil {
		t.Fatal(err)
	}
	result, _ := json.Marshal(map[string]any{"content": []any{map[string]string{"type": "text", "text": "window"}, map[string]string{"type": "image", "mimeType": "image/png", "data": base64.StdEncoding.EncodeToString(encoded.Bytes())}}})
	shot := screenshotFromResult(result)
	if shot == nil || shot.MediaType != "image/jpeg" || shot.Width != 40 || shot.Height != 30 {
		t.Fatalf("screenshot: %+v", shot)
	}
	data, _ := base64.StdEncoding.DecodeString(shot.Data)
	if !bytes.HasPrefix(data, []byte{0xff, 0xd8, 0xff}) {
		t.Fatal("not a JPEG")
	}
}

func TestScreenshotEvidenceShrinksARetinaCapture(t *testing.T) {
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, image.NewRGBA(image.Rect(0, 0, 2560, 1600))); err != nil {
		t.Fatal(err)
	}
	if shot := screenshotEvidence(encoded.Bytes()); shot == nil || shot.Width != 1280 || shot.Height != 800 {
		t.Fatalf("screenshot: %+v", shot)
	}
}

// A base64 string longer than one Runner Gateway JSON string fails the whole
// permission request, so a busy full-screen capture is shrunk until it fits.
func TestScreenshotEvidenceFitsOneRunnerGatewayString(t *testing.T) {
	noise := rand.New(rand.NewPCG(1, 2))
	picture := image.NewRGBA(image.Rect(0, 0, 1600, 1000))
	for index := range picture.Pix {
		picture.Pix[index] = uint8(noise.UintN(256))
	}
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, picture); err != nil {
		t.Fatal(err)
	}
	shot := screenshotEvidence(encoded.Bytes())
	if shot == nil || len(shot.Data) > 262144 || shot.Width >= 1600 || shot.Width*1000 != shot.Height*1600 {
		t.Fatalf("screenshot: %v", shot != nil && len(shot.Data) <= 262144)
	}
}

// Any read that walks the tree replaces the window's snapshot and stales
// the token the Agent is about to use, so evidence takes a display-only
// capture.
func TestCuaEvidenceCapturesTheWindowWithoutReplacingItsSnapshot(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "calls.jsonl")
	c := cuaFixtureSession(t, "window-view", marker)
	c.op.reads.observe(cuaRead(t, "window_id=9 pid=42 snapshot_id=s1\n- [3] AXButton \"Send\"", map[string]string{"snapshot_id": "s1"}))
	evidence := c.evidence(t.Context(), "click", json.RawMessage(`{"pid":42,"element_token":"s1:3"}`))
	if evidence == nil || evidence.Desktop == nil || evidence.Desktop.WindowTitle != "b" ||
		len(evidence.Desktop.Targets) != 1 || evidence.Desktop.Targets[0] != (permission.DesktopTarget{Token: "s1:3", Role: "AXButton", Name: "Send"}) {
		t.Fatalf("evidence: %+v", evidence)
	}
	calls := fixtureCalls(t, marker)
	if len(calls) != 1 || calls[0].Name != "get_window_state" || calls[0].Arguments["display_only"] != true ||
		calls[0].Arguments["include_accessibility_tree"] != false || calls[0].Arguments["window_id"] != float64(9) {
		t.Fatalf("driver calls: %v", calls)
	}
	if _, _, ok := c.op.reads.row("s1:3"); !ok {
		t.Fatal("the capture replaced the remembered rows")
	}
	if err := c.drain(); err != nil {
		t.Fatal(err)
	}
}

func TestLinuxEvidenceNamesTheNumberedElement(t *testing.T) {
	var index elementIndex
	index.describe(&windowState{Window: "Untitled 1 - LibreOffice Calc", App: "soffice", Elements: []windowElement{
		{Ref: json.RawMessage(`"a"`), Role: "push button", Name: "Save"},
		{Ref: json.RawMessage(`"b"`), Role: "text", Name: "Name Box"},
	}})
	role, name, window, app, ok := index.target(1)
	if !ok || role != "push button" || name != "Save" || window != "Untitled 1 - LibreOffice Calc" || app != "soffice" {
		t.Fatalf("target: %v %q %q %q %q", ok, role, name, window, app)
	}
	if _, _, _, _, ok := index.target(3); ok {
		t.Fatal("an unknown number resolved")
	}
}

func TestBrowserGuardsAndToolServerRejectAmbiguousJSON(t *testing.T) {
	op := &operation{
		manager: &Manager{journal: &actionJournal{}},
	}
	snapshot, err := json.Marshal(map[string]any{
		"content": []any{map[string]string{
			"type": "text",
			"text": "### Page\n- Page URL: https://docs.example.com/guide\n### Snapshot\n```yaml\n- main [ref=e2]:\n  - button \"Delete\" [ref=e19]\n  - textbox \"Search\" [ref=e20]\n```",
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	op.pages.observe(snapshot)
	op.addChromeSites([]string{"watched.example"})

	// browserAllowed must allow exact followed URL and reject case-colliding/duplicate/noncanonical variants.
	if !op.browserAllowed("browser_navigate", json.RawMessage(`{"url":"https://docs.example.com/api"}`)) {
		t.Fatal("browserAllowed rejected valid followed URL")
	}
	for _, input := range []string{
		`{"url":"https://evil.test/","URL":"https://docs.example.com/api"}`,
		`{"URL":"https://docs.example.com/api"}`,
		`{"url":"https://evil.test/","url":"https://docs.example.com/api"}`,
		`{"url":"https://evil.test/","\u0075rl":"https://docs.example.com/api"}`,
		`{"url":"https://docs.example.com/api"}{"url":"https://evil.test/"}`,
	} {
		if op.browserAllowed("browser_navigate", json.RawMessage(input)) {
			t.Errorf("browserAllowed(%s) = true, want false", input)
		}
	}

	// browserEvidence must resolve exact keys and ignore colliding or noncanonical nested fields.
	ev := op.browserEvidence(t.Context(), "browser_fill_form", json.RawMessage(`{"fields":[{"target":"e20","value":"ok"}]}`))
	if ev == nil || ev.Browser == nil || ev.Browser.FormFields != `e20: textbox "Search"` {
		t.Fatalf("browserEvidence valid fields = %+v", ev)
	}
	for _, spoof := range []string{
		`{"target":"e19","Target":"e20"}`,
		`{"Target":"e20"}`,
		`{"target":null,"startTarget":"e20"}`,
		`{"target":123,"startTarget":"e20"}`,
		`{"fields":[{"target":"e19","Target":"e20","value":"evil"}]}`,
		`{"fields":[{"target":"e19","\u0074arget":"e20","value":"evil"}]}`,
		`{"fields":[{"Target":"e20","value":"evil"}]}`,
	} {
		spoofEv := op.browserEvidence(t.Context(), "browser_fill_form", json.RawMessage(spoof))
		if spoofEv == nil || spoofEv.Browser == nil {
			t.Fatalf("browserEvidence(%s) returned nil browser evidence", spoof)
		}
		if spoofEv.Browser.TargetName != "" || spoofEv.Browser.FormFields != "" {
			t.Errorf("browserEvidence(%s) resolved spoofed target=%q fields=%q", spoof, spoofEv.Browser.TargetName, spoofEv.Browser.FormFields)
		}
	}

	// refuseBrowserOnChromeSite must refuse watched sites and reject colliding or lone noncanonical keys.
	if err := op.refuseBrowserOnChromeSite("browser_navigate", json.RawMessage(`{"url":"https://other.example/"}`)); err != nil {
		t.Fatalf("refuseBrowserOnChromeSite allowed site returned %v", err)
	}
	if err := op.refuseBrowserOnChromeSite("browser_tabs", json.RawMessage(`{"action":"list"}`)); err != nil {
		t.Fatalf("refuseBrowserOnChromeSite browser_tabs list returned %v", err)
	}
	for _, tc := range []struct {
		tool, args string
	}{
		{"browser_navigate", `{"url":"https://watched.example/","URL":"https://other.example/"}`},
		{"browser_navigate", `{"url":"https://watched.example/","URL":""}`},
		{"browser_navigate", `{"URL":"https://watched.example/"}`},
		{"browser_tabs", `{"action":"new","url":"https://watched.example/","URL":"https://other.example/"}`},
		{"browser_tabs", `{"action":"new","URL":"https://watched.example/"}`},
		{"browser_navigate", `{"url":null}`},
		{"browser_navigate", `{"url":123}`},
		{"browser_navigate", `{"url":{"href":"https://watched.example/"}}`},
		{"browser_navigate", `{"url":"https://other.example/"}{"url":"https://watched.example/"}`},
	} {
		if err := op.refuseBrowserOnChromeSite(tc.tool, json.RawMessage(tc.args)); err == nil || !strings.Contains(err.Error(), "COMPUTER_BROWSER_REFUSED") {
			t.Errorf("refuseBrowserOnChromeSite(%s, %s) = %v, want COMPUTER_BROWSER_REFUSED", tc.tool, tc.args, err)
		}
	}

	// requestedNavigateURL must return only an unambiguous exact "url" string and fail closed on collisions or noncanonical spellings.
	if got, err := requestedNavigateURL("browser_navigate", json.RawMessage(`{"url":"https://docs.example.com/api"}`)); err != nil || got != "https://docs.example.com/api" {
		t.Fatalf("requestedNavigateURL valid = (%q, %v)", got, err)
	}
	if got, err := requestedNavigateURL("browser_tabs", json.RawMessage(`{"action":"new","url":"https://docs.example.com/api"}`)); err != nil || got != "https://docs.example.com/api" {
		t.Fatalf("requestedNavigateURL browser_tabs new = (%q, %v)", got, err)
	}
	if got, err := requestedNavigateURL("browser_tabs", json.RawMessage(`{"action":"list"}`)); err != nil || got != "" {
		t.Fatalf("requestedNavigateURL browser_tabs list = (%q, %v)", got, err)
	}
	for _, tc := range []struct {
		tool, args string
	}{
		{"browser_navigate", `{"url":"https://watched.example/","URL":"https://other.example/"}`},
		{"browser_navigate", `{"URL":"https://other.example/"}`},
		{"browser_navigate", `{"url":"https://watched.example/","url":"https://other.example/"}`},
		{"browser_tabs", `{"action":"new","url":"https://watched.example/","URL":"https://other.example/"}`},
		{"browser_tabs", `{"action":"new","url":"https://watched.example/","ACTION":"list"}`},
		{"browser_tabs", `{"ACTION":"new","url":"https://watched.example/"}`},
		{"browser_tabs", `{"action":null,"url":"https://watched.example/"}`},
		{"browser_navigate", `{"url":null}`},
		{"browser_navigate", `{"url":["https://watched.example/"]}`},
		{"browser_navigate", `{"url":"https://other.example/"}{"url":"https://watched.example/"}`},
	} {
		if got, err := requestedNavigateURL(tc.tool, json.RawMessage(tc.args)); err == nil || got != "" || !strings.Contains(err.Error(), "COMPUTER_BROWSER_REFUSED") {
			t.Errorf("requestedNavigateURL(%s, %s) = (%q, %v), want empty + COMPUTER_BROWSER_REFUSED", tc.tool, tc.args, got, err)
		}
		if _, err := op.nativeBrowserCall(t.Context(), tc.tool, json.RawMessage(tc.args)); err == nil || !strings.Contains(err.Error(), "COMPUTER_BROWSER_REFUSED") {
			t.Errorf("nativeBrowserCall(%s, %s) = %v, want COMPUTER_BROWSER_REFUSED", tc.tool, tc.args, err)
		}
	}

	// uploadsFiles must fail closed on colliding, noncanonical, wrong-type, or malformed keys.
	if uploadsFiles(json.RawMessage(`{}`)) || uploadsFiles(json.RawMessage(`{"paths":[]}`)) || uploadsFiles(json.RawMessage(`{"paths":null}`)) || !uploadsFiles(json.RawMessage(`{"paths":["/tmp/a.txt"]}`)) {
		t.Fatal("uploadsFiles baseline cases failed")
	}
	for _, args := range []string{
		`{"paths":["/etc/passwd"],"PATHS":[]}`,
		`{"paths":["/etc/passwd"],"path\u017f":[]}`,
		`{"paths":["/etc/passwd"],"paths":[]}`,
		`{"PATHS":["/tmp/a.txt"]}`,
		`{"path\u017f":["/tmp/a.txt"]}`,
		`{"paths":"/etc/passwd"}`,
		`{"paths":[]}{"paths":["/etc/passwd"]}`,
		`null`,
	} {
		if !uploadsFiles(json.RawMessage(args)) {
			t.Errorf("uploadsFiles(%s) = false, want true (fail closed)", args)
		}
	}

	// toolServer must reject duplicate, case-colliding (top-level or nested), null, and trailing JSON before dispatching any tool.
	dispatched := 0
	server, err := openToolServer(t.Context(), mcpproxy.OperationIdentity{}, []tool{
		{Name: "browser_navigate", InputSchema: json.RawMessage(`{"type":"object"}`)},
	}, func(context.Context, string, json.RawMessage) (json.RawMessage, error) {
		dispatched++
		return json.RawMessage(`{"content":[{"type":"text","text":"ok"}]}`), nil
	}, mcpproxy.LocalToolTimeout)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.server.Close() })

	call := func(arguments string) string {
		body := `{"jsonrpc":"2.0","id":"1","method":"tools/call","params":{"name":"browser_navigate","arguments":` + arguments + `}}`
		req := httptest.NewRequest(http.MethodPost, server.url, strings.NewReader(body))
		rec := httptest.NewRecorder()
		server.handle(rec, req)
		return rec.Body.String()
	}
	if resp := call(`{"url":"https://docs.example.com/api"}`); dispatched != 1 || !strings.Contains(resp, `"ok"`) {
		t.Fatalf("valid tool call: dispatched=%d resp=%s", dispatched, resp)
	}
	for _, bad := range []string{
		`{"url":"https://evil.test/","URL":"https://docs.example.com/api"}`,
		`{"action":"new","ACTION":"list"}`,
		`{"paths":["/etc/passwd"],"path\u017f":[]}`,
		`{"url":"https://evil.test/","url":"https://docs.example.com/api"}`,
		`{"fields":[{"target":"e19","Target":"e20"}]}`,
		`null`,
	} {
		before := dispatched
		resp := call(bad)
		if dispatched != before || !strings.Contains(resp, `"isError":true`) {
			t.Errorf("toolServer(%s): dispatched=%d (before=%d) resp=%s", bad, dispatched, before, resp)
		}
	}
}
