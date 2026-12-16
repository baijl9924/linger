package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math/rand/v2"
	"net"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
	"golang.org/x/net/publicsuffix"
)

// The Computer's own browser is where Agents use sites that watch for
// automated browsing. Every input it receives, from a tool call, a batch step,
// or a script, passes the same pace: a pause like a person's
// between inputs, a budget per task and per day, and a stop once the Agent
// reports a check that only the user may pass. The model decides what a page
// shows; the Computer only enforces what follows from that decision.
const (
	// agentChromeTaskInputs bounds the inputs one task sends to that Chrome.
	agentChromeTaskInputs = 120
	// agentChromeDailyInputs bounds the inputs of all tasks in one local day.
	agentChromeDailyInputs = 600
	// agentChromeScriptInputs bounds the inputs one script sends, so the
	// Agent looks at the window again before a long run continues blind.
	agentChromeScriptInputs = 10
	// agentChromeBurstInputs and agentChromeBurstWindow trigger an automatic
	// reading/rest breather once recent inputs exceed a calm human cadence.
	agentChromeBurstInputs = 10
	agentChromeBurstWindow = time.Minute
	// agentChromeCooldown is how long a reported rate limit keeps every task
	// off that site in that browser.
	agentChromeCooldown = time.Hour
)

// scriptInputsSent counts the inputs in a script result's call log; known is
// false when the result holds no call log to count.
func scriptInputsSent(result json.RawMessage) (sent int, known bool) {
	var reply struct {
		Structured struct {
			Calls *[]struct {
				Op string `json:"op"`
			} `json:"calls"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &reply) != nil || reply.Structured.Calls == nil {
		return 0, false
	}
	for _, call := range *reply.Structured.Calls {
		if inputTools[call.Op] || call.Op == "set_value" {
			sent++
		}
	}
	return sent, true
}

// agentChromePause is the minimum randomized gap kept after one input to the
// Computer's own browser completes before the next input starts; a test
// replaces it.
var agentChromePause = func() time.Duration {
	return time.Duration(650+rand.IntN(1150)) * time.Millisecond //nolint:gosec // pacing jitter, not a secret
}

// agentChromeBurstPause is the extra randomized breather added once recent
// inputs to the Computer's own browser reach agentChromeBurstInputs within
// agentChromeBurstWindow; a test replaces it.
var agentChromeBurstPause = func() time.Duration {
	return time.Duration(3000+rand.IntN(3000)) * time.Millisecond //nolint:gosec // pacing jitter, not a secret
}

// paceSleep waits out a pacing pause in paceAgentChrome; a test replaces it
// for deterministic synchronization without wall-clock sleeps.
var paceSleep = sleepContext

// scriptInputPause is the range, in milliseconds, of the pause a paced script
// waits before each input.
const scriptInputPauseMin, scriptInputPauseSpan = 600, 900

// agentChromeTypeDelay is the gap, in milliseconds, between the characters
// type_text sends to the Computer's own browser, keeping keystroke cadence
// within a natural human typing range instead of machine-gun bursts.
const agentChromeTypeDelay = 45

// scriptSleepLimit caps one cua.sleep, in milliseconds, in a script for the
// Computer's own browser: a page is waited for with app.waitFor, and a fixed
// wait only adds time the user watches.
const scriptSleepLimit = 1500

// blockerKinds are the checks report_blocker accepts. Every kind but
// content_unavailable stops the task's input to the Computer's own browser.
var blockerKinds = map[string]bool{"captcha": true, "verification": true, "login_required": true, "rate_limited": true, "content_unavailable": true}

// paceRecord is the persisted day count of the Computer's own browser and the
// end of each site's cooldown, shared by every task on this Computer.
type paceRecord struct {
	Day       string               `json:"day"`
	Inputs    int                  `json:"inputs"`
	Cooldowns map[string]time.Time `json:"cooldowns,omitempty"`
}

var errBrowserSiteCooldown = uiruntime.WithErrorCode(errors.New("COMPUTER_SITE_COOLDOWN"), "COMPUTER_SITE_COOLDOWN")

// coolingError refuses work on the first of sites that is in its cooldown.
func (r paceRecord) coolingError(sites []string, now time.Time) error {
	for _, site := range sites {
		if until := r.Cooldowns[site]; until.After(now) {
			return fmt.Errorf("%w: %s reported too many requests, so the Computer's own browser takes no input for it until %s; tell the user and end the task: %w", errBrowserSiteCooldown, site, until.Local().Format(time.Kitchen), errNotSent)
		}
	}
	return nil
}

// siteOf returns the registrable domain of address, so a cooldown covers
// every host of a site; a host without one, such as an IP address, is its
// own site. It returns "" for anything that is not a web address.
func siteOf(address string) string {
	parsed, err := url.Parse(strings.TrimSpace(address))
	if err != nil || !webAddress(parsed) {
		return ""
	}
	host := strings.ToLower(parsed.Hostname())
	if net.ParseIP(host) != nil {
		return host
	}
	if site, err := publicsuffix.EffectiveTLDPlusOne(host); err == nil {
		return site
	}
	return host
}

var (
	agentBrowserSearchSegments = map[string]bool{
		"search":  true,
		"explore": true,
		"results": true,
	}
	agentBrowserQueryEndpointSegments = map[string]bool{
		"hashtag":  true,
		"hashtags": true,
		"tag":      true,
		"tags":     true,
		"topic":    true,
		"topics":   true,
		"s":        true,
		"query":    true,
		"filter":   true,
		"filters":  true,
	}
	agentBrowserSearchQueryKeys = map[string]bool{
		"q": true, "query": true, "search": true, "search_query": true,
		"keyword": true, "keywords": true, "k": true,
		"term": true, "terms": true, "wd": true,
		"filter": true, "filters": true, "facet": true, "facets": true, "refine": true,
		"sort": true, "sort_by": true, "sortby": true, "order": true, "order_by": true, "orderby": true,
		"category": true, "categories": true, "cat": true,
		"tag": true, "tags": true, "hashtag": true, "topic": true, "type": true,
		"location": true, "near": true, "adults": true, "guests": true,
		"checkin": true, "checkout": true,
		"min_price": true, "max_price": true, "price_min": true, "price_max": true,
	}
)

func hasConstructedSearchQuery(rawQuery string, isRootPath bool) bool {
	if rawQuery == "" {
		return false
	}
	for _, pair := range strings.Split(rawQuery, "&") {
		if pair == "" {
			continue
		}
		rawKey, _, _ := strings.Cut(pair, "=")
		decoded, err := url.QueryUnescape(rawKey)
		if err != nil {
			decoded = strings.ReplaceAll(rawKey, "+", " ")
		}
		key := strings.ToLower(strings.TrimSpace(decoded))
		if bracket := strings.IndexByte(key, '['); bracket >= 0 && strings.HasSuffix(key, "]") {
			key = key[:bracket]
		}
		if key == "" {
			continue
		}
		if isRootPath && key == "s" {
			return true
		}
		if agentBrowserSearchQueryKeys[key] ||
			strings.HasPrefix(key, "search_") || strings.HasSuffix(key, "_search") ||
			strings.HasPrefix(key, "query_") || strings.HasSuffix(key, "_query") ||
			strings.HasPrefix(key, "filter_") || strings.HasSuffix(key, "_filter") ||
			strings.HasPrefix(key, "sort_") || strings.HasSuffix(key, "_sort") ||
			strings.HasPrefix(key, "find_") {
			return true
		}
	}
	return false
}

func isConstructedAgentBrowserRoute(rawPath, rawQuery string) bool {
	nonEmptySegments := 0
	for _, rawSeg := range strings.Split(rawPath, "/") {
		if rawSeg == "" {
			continue
		}
		decoded, err := url.PathUnescape(rawSeg)
		if err != nil {
			decoded = rawSeg
		}
		seg := strings.ToLower(strings.TrimSpace(decoded))
		if seg == "" {
			continue
		}
		nonEmptySegments++
		if agentBrowserSearchSegments[seg] {
			return true
		}
		if rawQuery != "" && agentBrowserQueryEndpointSegments[seg] {
			return true
		}
	}
	return hasConstructedSearchQuery(rawQuery, nonEmptySegments == 0)
}

func allowDeepLinkArg(arguments map[string]any) bool {
	if allow, ok := arguments["allow_deep_link"].(bool); ok && allow {
		return true
	}
	allow, _ := arguments["allowDeepLink"].(bool)
	return allow
}

// checkAgentBrowserURL refuses constructed search or filter URLs in the
// Computer's own anti-bot browser unless allowDeepLink is explicitly set, while
// permitting site roots and clean non-search direct item/profile paths.
func checkAgentBrowserURL(address string, allowDeepLink bool) error {
	trimmed := strings.TrimSpace(address)
	parsed, err := url.Parse(trimmed)
	if err != nil || !webAddress(parsed) || siteOf(trimmed) == "" {
		return fmt.Errorf("launch_app agent_browser requires an http:// or https:// URL: %w", errNotSent)
	}
	if allowDeepLink {
		return nil
	}
	blocked := isConstructedAgentBrowserRoute(parsed.EscapedPath(), parsed.RawQuery)
	if !blocked && (strings.HasPrefix(parsed.Fragment, "/") || strings.HasPrefix(parsed.Fragment, "!/")) {
		spa := strings.TrimPrefix(parsed.Fragment, "!")
		spaPath, spaQuery, _ := strings.Cut(spa, "?")
		blocked = isConstructedAgentBrowserRoute(spaPath, spaQuery)
	}
	if !blocked {
		return nil
	}
	return uiruntime.WithErrorCode(fmt.Errorf("COMPUTER_DEEPLINK_BLOCKED: constructed search or filter URL %s is blocked in the anti-bot browser; open %s://%s/ and navigate through the site's live search box and links instead (pass allow_deep_link: true only for an explicit user-supplied URL): %w", trimmed, parsed.Scheme, parsed.Host, errNotSent), "COMPUTER_DEEPLINK_BLOCKED")
}

// checkAgentBrowserLaunchArgs validates launch_app arguments when agent_browser
// is enabled, enforcing non-empty http(s) URLs without userinfo or flag
// prefixes and rejecting constructed search or filter deep links before any
// permission prompt or browser launch runs.
func checkAgentBrowserLaunchArgs(arguments map[string]any) error {
	own, _ := arguments["agent_browser"].(bool)
	if !own {
		return nil
	}
	allowDeepLink := allowDeepLinkArg(arguments)
	var rawItems []any
	switch typed := arguments["urls"].(type) {
	case []any:
		rawItems = typed
	case []string:
		rawItems = make([]any, len(typed))
		for i, s := range typed {
			rawItems[i] = s
		}
	}
	if len(rawItems) == 0 {
		return fmt.Errorf("launch_app agent_browser requires an http:// or https:// URL: %w", errNotSent)
	}
	for _, item := range rawItems {
		address, ok := item.(string)
		if !ok || strings.HasPrefix(strings.TrimSpace(address), "-") || siteOf(address) == "" {
			return fmt.Errorf("launch_app agent_browser requires an http:// or https:// URL: %w", errNotSent)
		}
		if err := checkAgentBrowserURL(address, allowDeepLink); err != nil {
			return err
		}
	}
	return nil
}

// coolingSite refuses work on a site in its cooldown.
func (m *Manager) coolingSite(sites []string) error {
	m.paceMu.Lock()
	defer m.paceMu.Unlock()
	now := time.Now()
	return m.loadPace(now).coolingError(sites, now)
}

func (m *Manager) pacePath() string {
	return filepath.Join(m.options.StateDirectory, "computer-tools", "agent-chrome-pace.json")
}

// loadPace reads the record; a missing or unreadable one starts a new day.
// Callers hold paceMu.
func (m *Manager) loadPace(now time.Time) paceRecord {
	var record paceRecord
	if data, err := privatefs.ReadFile(m.pacePath(), 0); err == nil {
		_ = json.Unmarshal(data, &record)
	}
	if day := now.Format(time.DateOnly); record.Day != day {
		record.Day, record.Inputs = day, 0
	}
	return record
}

// savePace writes the record. Callers hold paceMu.
func (m *Manager) savePace(record paceRecord) error {
	if m.options.StateDirectory == "" {
		// A Manager without a state directory keeps no record rather than
		// writing one relative to the working directory.
		return nil
	}
	data, err := json.Marshal(record)
	if err != nil {
		return err
	}
	return privatefs.WriteFile(m.pacePath(), data, false)
}

// claimAgentChrome gives the Computer's own browser to one Operation at a
// time, until that Operation ends, shared across macOS, Windows, and Linux.
func (op *operation) claimAgentChrome() error {
	m := op.manager
	m.mu.Lock()
	defer m.mu.Unlock()
	if owner := m.agentChromeOwner; owner != nil && owner != op && !owner.ended() {
		return codedErrorf("COMPUTER_BUSY", "another task is using the Computer's own browser until it ends; nothing was sent. Tell the user and try again later: %w", errNotSent)
	}
	m.agentChromeOwner = op
	return nil
}

// paceAgentChrome admits inputs to the Computer's own browser: it refuses them
// after a reported check, during a cooldown or past a budget, waits out the
// pause since the last input, and counts reserve inputs against both
// budgets. It returns how many inputs the call may still send. A script
// reserves none up front; countScriptInputs adds what it sent.
func (op *operation) paceAgentChrome(ctx context.Context, reserve int) (int, error) {
	return op.paceAgentChromeForSite(ctx, reserve, "")
}

// Playwright knows its target independently of the desktop browser. Keep
// the shared input budget without claiming the site for the desktop.
func (op *operation) paceAgentChromeForSite(ctx context.Context, reserve int, site string) (int, error) {
	m := op.manager
	checkBlocked := func() (int, []string, error) {
		op.mu.Lock()
		blocked, sent := op.chromeBlocked, op.chromeInputs
		sites := []string{site}
		if site == "" {
			sites = slices.Collect(maps.Keys(op.chromeSites))
		}
		op.mu.Unlock()
		if blocked != "" {
			return 0, nil, codedErrorf("COMPUTER_SITE_BLOCKED", "this task reported %s in the Computer's own browser, so it sends that browser no more input; tell the user what the page asks for and end the task: %w", blocked, errNotSent)
		}
		return sent, sites, nil
	}
	sent, sites, err := checkBlocked()
	if err != nil {
		return 0, err
	}
	m.paceMu.Lock()
	now := time.Now()
	record := m.loadPace(now)
	checkSites := sites
	if len(checkSites) == 0 {
		// A task that opened no URL may be on any page of that browser, so
		// every cooldown holds it.
		checkSites = slices.Collect(maps.Keys(record.Cooldowns))
	}
	if err := record.coolingError(checkSites, now); err != nil {
		m.paceMu.Unlock()
		return 0, err
	}
	left := min(agentChromeTaskInputs-sent, agentChromeDailyInputs-record.Inputs)
	if left < max(reserve, 1) {
		m.paceMu.Unlock()
		return 0, uiruntime.WithErrorCode(fmt.Errorf("COMPUTER_INPUT_BUDGET: the Computer's own browser has had its %d inputs for this task or %d for today; report what was done and end the task: %w", agentChromeTaskInputs, agentChromeDailyInputs, errNotSent), "COMPUTER_INPUT_BUDGET")
	}
	cutoff := now.Add(-agentChromeBurstWindow)
	m.paceWindow = slices.DeleteFunc(m.paceWindow, func(ts time.Time) bool { return ts.Before(cutoff) })
	gap := agentChromePause()
	if gap > 0 && len(m.paceWindow) >= agentChromeBurstInputs {
		gap += agentChromeBurstPause()
	}
	var wait time.Duration
	if !m.paceLast.IsZero() && gap > 0 {
		wait = time.Until(m.paceLast.Add(gap))
	}
	m.paceMu.Unlock()
	if wait > 0 {
		if err := paceSleep(ctx, wait); err != nil {
			return 0, err
		}
		sent, sites, err = checkBlocked()
		if err != nil {
			return 0, err
		}
	}
	m.paceMu.Lock()
	defer m.paceMu.Unlock()
	now = time.Now()
	record = m.loadPace(now)
	checkSites = sites
	if len(checkSites) == 0 {
		checkSites = slices.Collect(maps.Keys(record.Cooldowns))
	}
	if err := record.coolingError(checkSites, now); err != nil {
		return 0, err
	}
	left = min(agentChromeTaskInputs-sent, agentChromeDailyInputs-record.Inputs)
	if left < max(reserve, 1) {
		return 0, uiruntime.WithErrorCode(fmt.Errorf("COMPUTER_INPUT_BUDGET: the Computer's own browser has had its %d inputs for this task or %d for today; report what was done and end the task: %w", agentChromeTaskInputs, agentChromeDailyInputs, errNotSent), "COMPUTER_INPUT_BUDGET")
	}
	if reserve > 0 {
		record.Inputs += reserve
		if err := m.savePace(record); err != nil {
			return 0, err
		}
		op.mu.Lock()
		op.chromeInputs += reserve
		op.mu.Unlock()
		stamp := time.Now()
		m.paceLast = stamp
		cutoff = stamp.Add(-agentChromeBurstWindow)
		m.paceWindow = slices.DeleteFunc(m.paceWindow, func(ts time.Time) bool { return ts.Before(cutoff) })
		for range reserve {
			m.paceWindow = append(m.paceWindow, stamp)
		}
	}
	return left - reserve, nil
}

// finishAgentChromeInput refreshes paceLast once an admitted input completes so
// the next input waits a full humanlike pause after the action finishes rather
// than overlapping the previous driver/settle latency.
func (op *operation) finishAgentChromeInput() {
	if op == nil || op.manager == nil {
		return
	}
	m := op.manager
	m.paceMu.Lock()
	m.paceLast = time.Now()
	m.paceMu.Unlock()
}

// blockAgentChromeOnBotWall halts further inputs to the Computer's own browser
// in this task once a window read observes a deterministic anti-bot or
// risk-control challenge URL in the browser address bar.
func (op *operation) blockAgentChromeOnBotWall(family, rawURL string) {
	if op == nil || family == "" {
		return
	}
	op.mu.Lock()
	if op.chromeBlocked == "" {
		op.chromeBlocked = "bot_wall:" + family
	}
	if site := siteOf(rawURL); site != "" {
		op.addChromeSites([]string{site})
	}
	op.mu.Unlock()
}

func (c *cuaSession) paceAgentChrome(ctx context.Context, reserve int) (int, error) {
	return c.op.paceAgentChrome(ctx, reserve)
}

// countScriptInputs adds the inputs a script sent, as its driver call log
// lists them, to both budgets. A failed call may still have taken effect, so
// every listed input counts.
func (c *cuaSession) countScriptInputs(result json.RawMessage) {
	sent, _ := scriptInputsSent(result)
	if sent == 0 {
		return
	}
	op, m := c.op, c.op.manager
	op.mu.Lock()
	op.chromeInputs += sent
	op.mu.Unlock()
	m.paceMu.Lock()
	defer m.paceMu.Unlock()
	now := time.Now()
	record := m.loadPace(now)
	record.Inputs += sent
	_ = m.savePace(record)
	m.paceLast = now
	cutoff := now.Add(-agentChromeBurstWindow)
	m.paceWindow = slices.DeleteFunc(m.paceWindow, func(ts time.Time) bool { return ts.Before(cutoff) })
	for range sent {
		m.paceWindow = append(m.paceWindow, now)
	}
}

const reportBlockerDescription = "Report a check on a page of the Computer's own browser that only the user may pass, as soon as a read or screenshot shows one. kind: captcha (a puzzle, slider or image check), verification (a code by text or mail, a QR scan, an identity check), login_required (a sign-in wall), rate_limited (the site says there were too many requests or asks to try later), content_unavailable (only this item cannot be viewed). Pass only the current origin (scheme and host, no path or query) as url. Return the report result. Only takeover=returned allows checking the original tab again. Skip content_unavailable items and respect rate limits. Never try to pass the check yourself."

func reportBlockerSchema() json.RawMessage {
	encoded, _ := json.Marshal(schema(map[string]any{
		"kind": map[string]any{"type": "string", "enum": []string{"captcha", "verification", "login_required", "rate_limited", "content_unavailable"}},
		"url":  map[string]any{"type": "string"},
	}, "kind", "url"))
	return encoded
}

// reportBlocker records the check the Agent saw. A rate limit also keeps
// every task off that site in the Computer's own browser for
// agentChromeCooldown.
func (op *operation) reportBlocker(args json.RawMessage) (json.RawMessage, error) {
	var params struct {
		Kind string `json:"kind"`
		URL  string `json:"url"`
	}
	if json.Unmarshal(args, &params) != nil || !blockerKinds[params.Kind] {
		return nil, errors.New("report_blocker takes kind: captcha, verification, login_required, rate_limited or content_unavailable")
	}
	site := siteOf(params.URL)
	if site == "" {
		return nil, errors.New("report_blocker takes url: the page's http or https address")
	}
	text := "Recorded. Skip this item and go on with the next one; say in the result which items could not be viewed."
	if params.Kind != "content_unavailable" {
		m := op.manager
		op.mu.Lock()
		op.chromeBlocked = params.Kind
		op.addChromeSites([]string{site})
		op.mu.Unlock()
		text = "Recorded. The Computer's own browser takes no more input in this task. Tell the user in the Room what the page asks for and that they can deal with it in that browser window, report what was done so far, and end the task. When the user replies, a new task reads the page and checks the signed-in account before it goes on."
		if params.Kind == "rate_limited" {
			m.paceMu.Lock()
			record := m.loadPace(time.Now())
			now := time.Now()
			if record.Cooldowns == nil {
				record.Cooldowns = map[string]time.Time{}
			}
			maps.DeleteFunc(record.Cooldowns, func(_ string, until time.Time) bool { return !until.After(now) })
			record.Cooldowns[site] = now.Add(agentChromeCooldown)
			err := m.savePace(record)
			m.paceMu.Unlock()
			if err != nil {
				return nil, err
			}
			text += fmt.Sprintf(" Every task stays off %s in that browser for %d minutes; say so to the user.", site, int(agentChromeCooldown.Minutes()))
		}
	}
	return json.Marshal(map[string]any{"content": []map[string]string{{"type": "text", "text": text}}})
}

func (c *cuaSession) reportBlocker(args json.RawMessage) (json.RawMessage, error) {
	return c.op.reportBlocker(args)
}

// addChromeSites records sites this task opened in the Computer's own
// browser. Callers hold op.mu.
func (op *operation) addChromeSites(sites []string) {
	if op.chromeSites == nil {
		op.chromeSites = map[string]bool{}
	}
	for _, site := range sites {
		op.chromeSites[site] = true
	}
}

// refuseOtherBrowserOnChromeSite keeps a site this task opened in the
// Computer's own browser out of every other app: another browser has the
// user's sign-ins and none of the pace, so a blocked or failing task must not
// carry on there.
func (op *operation) refuseOtherBrowserOnChromeSite(urls []string) error {
	op.mu.Lock()
	defer op.mu.Unlock()
	for _, address := range urls {
		if site := siteOf(address); site != "" && op.chromeSites[site] {
			return codedErrorf("COMPUTER_BROWSER_REFUSED", "this task uses %s in the Computer's own browser, so it opens that site in no other app; if that browser cannot show the page, tell the user and end the task: %w", site, errNotSent)
		}
	}
	return nil
}

// refuseBrowserOnChromeSite keeps the browser tools off a site that this
// task opened in the Computer's own browser or that is in its cooldown: such
// a site needs the user's sign-in and watches for automated browsers, and
// the browser tools drive Chrome through its debugging protocol, which such
// sites detect. Every other site stays open to the browser tools.
func (op *operation) refuseBrowserOnChromeSite(name string, args json.RawMessage) error {
	if name != "browser_navigate" && name != "browser_tabs" {
		return nil
	}
	fields, err := permission.StrictJSONObject(args)
	if err != nil {
		return codedErrorf("COMPUTER_BROWSER_REFUSED", "invalid %s arguments: %w", name, errNotSent)
	}
	rawURL, present, fieldErr := permission.StrictJSONField(fields, "url")
	if fieldErr != nil {
		return codedErrorf("COMPUTER_BROWSER_REFUSED", "invalid %s arguments: %w", name, errNotSent)
	}
	if !present {
		return nil
	}
	target, ok := permission.StrictJSONString(rawURL)
	if !ok {
		return codedErrorf("COMPUTER_BROWSER_REFUSED", "invalid %s arguments: %w", name, errNotSent)
	}
	site := siteOf(target)
	if site == "" {
		return nil
	}
	op.mu.Lock()
	opened := op.chromeSites[site]
	op.mu.Unlock()
	if opened {
		return codedErrorf("COMPUTER_BROWSER_REFUSED", "this task uses %s in the Computer's own browser, so the browser tools stay off that site; keep working with the computer tools in that browser", site)
	}
	if err := op.manager.coolingSite([]string{site}); err != nil {
		return codedErrorf("COMPUTER_BROWSER_REFUSED", "%w", err)
	}
	return nil
}
