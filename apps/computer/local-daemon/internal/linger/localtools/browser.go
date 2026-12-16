package localtools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"golang.org/x/net/publicsuffix"
)

// nativeDesktop reports a platform whose browser and desktop tools act on
// the logged-in user's own desktop rather than on a Personal Cloud container.
func nativeDesktop() bool {
	return runtime.GOOS == "darwin" || runtime.GOOS == "windows" || runtime.GOOS == "linux"
}

// profileWait bounds how long a task waits for another task that holds the
// same everyday Chrome profile, below the MCP client's tool timeout.
var profileWait = 40 * time.Second

// profileRetry is how often a waiting task asks an idle Live call for the
// profile again; a variable so tests can retry without a real second.
var profileRetry = time.Second

// liveProfileWait is shorter: the user is waiting on the line, and the voice
// model answers that the browser is busy instead of falling silent.
var liveProfileWait = 8 * time.Second

var errBrowserBusy = codedError("BROWSER_BUSY", "the user's Chrome is in use by another task or browser call. No action was taken; retry after it finishes")

// browserReadTools are Playwright MCP tools that inspect page state without
// mutating tabs or DOM; once a browser session is already running they use
// journal.beginRead to skip per-call journal file fsyncs.
var browserReadTools = map[string]bool{
	"browser_snapshot":         true,
	"browser_take_screenshot":  true,
	"browser_console_messages": true,
	"browser_network_requests": true,
}

// browserCallTiming splits one Playwright MCP call into transport round-trip
// and local snapshot file-inline phases for latency attribution.
type browserCallTiming struct {
	stdioMs           int64
	diskInlineMs      int64
	snapshotBytes     int
	inlineSkippedDisk bool
}

// nativeBrowserCall runs one browser tool in the Agent Chrome profile or in
// the owner's connected Chrome. It never depends on the desktop driver and
// runs in its Agent's browser lane, beside desktop input and other Agents'
// browser calls.
func (op *operation) nativeBrowserCall(ctx context.Context, name string, args json.RawMessage) (output json.RawMessage, callErr error) {
	started := time.Now()
	reused := false
	isUserChrome := false
	var timing browserCallTiming
	defer func() {
		slog.Info("browser.call.timing",
			"tool", name,
			"user_chrome", isUserChrome,
			"reused", reused,
			"stdio_ms", timing.stdioMs,
			"disk_inline_ms", timing.diskInlineMs,
			"snapshot_bytes", timing.snapshotBytes,
			"inline_skipped_disk", timing.inlineSkippedDisk,
			"total_ms", time.Since(started).Milliseconds(),
			"failed", callErr != nil,
		)
	}()
	args, err := op.rewriteWorkspaceFileNavigate(name, args)
	if err != nil {
		return nil, err
	}
	requestedURL, err := requestedNavigateURL(name, args)
	if err != nil {
		return nil, err
	}
	op.manager.retryCleanup()
	// Calls of one task take turns from here on: switching to the owner's
	// Chrome below ends the session an earlier call may still be using.
	release, err := op.holdBrowserCalls(ctx)
	if err != nil {
		return nil, err
	}
	defer release()
	op.mu.Lock()
	stopped := op.takeoverStopped
	op.mu.Unlock()
	if stopped {
		return nil, errors.New("COMPUTER_SITE_BLOCKED: browser takeover ended without return")
	}
	resuming := op.pages.returnedID != ""
	if resuming && name != "browser_snapshot" {
		return nil, fmt.Errorf("BROWSER_OBSERVE_REQUIRED: read the returned tab with ui.page() without a URL first: %w", errNotSent)
	}
	chrome, err := op.resolveUserChrome(ctx)
	if err != nil {
		return nil, err
	}
	isUserChrome = chrome != nil
	if resuming && isUserChrome {
		return nil, op.stopTakeoverResume()
	}
	if requestedURL != "" {
		if site := siteOf(requestedURL); site != "" {
			if rec, ok := op.manager.domainRouteRecordFor(op.spec.TenantID, op.spec.OwnerActorID, requestedURL); ok && domainRouteShouldShortCircuitForChannel(rec, chrome != nil) {
				return nil, fmt.Errorf("%w: %s is remembered for the zero-CDP humanlike-browse channel; do not use browser tools on this domain. Open its home page directly with await ui.humanPage(%q) (or ui.computer.launch_app({agent_browser: true, urls: [%q]})): %w", errBrowserRouteHumanlike, site, homeURLFor(requestedURL), homeURLFor(requestedURL), errNotSent)
			}
		}
	}
	if chrome != nil && op.browser != nil && (op.browser.closed() || op.browser.isRelayClosed()) {
		if err := op.dropBrowserSession(); err != nil {
			return nil, err
		}
	}
	seat := ""
	if chrome != nil {
		if seat, err = op.holdUserChromeProfile(ctx, chrome); err != nil {
			return nil, err
		}
	}
	ctx, releaseLane, err := op.manager.holdLane(ctx, browserLane(op.spec.AgentID))
	if err != nil {
		return nil, err
	}
	defer releaseLane()
	ctx, releaseFocus, err := op.manager.holdBrowserFocus(ctx)
	if err != nil {
		return nil, err
	}
	defer releaseFocus()
	if resuming && !op.originalBrowserAvailable(ctx) {
		return nil, op.stopTakeoverResume()
	}
	if chrome == nil && !resuming {
		if err := op.dropExitedBrowser(); err != nil {
			return nil, err
		}
	}
	// This task holds one unknown action at a time: an Agent Chrome action
	// left before the owner connected their Chrome settles when the task
	// ends, and a second one would take its place.
	op.mu.Lock()
	unknown := op.browserUnknown != nil
	op.mu.Unlock()
	if unknown {
		return nil, codedErrorf("COMPUTER_ACTION_UNKNOWN", "an earlier browser action of this task has no verified cleanup receipt; the browser stays blocked until the task ends: %w", errNotSent)
	}
	// Keep the same action budgets when the private browser hosts a
	// site that would ordinarily run in a native window.
	if op.manager.takeover != nil && chrome == nil && !op.live && !browserReadTools[name] {
		targetURL := requestedURL
		if targetURL == "" {
			targetURL, _ = op.pages.current()
		}
		if _, err := op.paceAgentChromeForSite(ctx, 1, siteOf(targetURL)); err != nil {
			return nil, err
		}
		defer op.finishAgentChromeInput()
	}
	// An Agent Chrome action is recorded for that Agent; one in the owner's
	// Chrome for the seat this task holds, which another task may take next.
	journalName := browserLane(op.spec.AgentID)
	if chrome != nil {
		journalName = chromeProfileJournal(seat)
		// The seat follows the installed extension. An action left on the
		// whole profile before an upgrade may still reach this Agent's tabs.
		if seat != chrome.Profile {
			whole, err := op.manager.namedJournal(chromeProfileJournal(chrome.Profile))
			if err != nil {
				return nil, err
			}
			if unknown := whole.unknownAction(); unknown != "" {
				return nil, codedErrorf("COMPUTER_ACTION_UNKNOWN", "an earlier action in this Chrome profile has no verified cleanup receipt; %s: %w", unknown, errNotSent)
			}
		}
	}
	journal, err := op.manager.namedJournal(journalName)
	if err != nil {
		return nil, err
	}
	id := actionIdentity{AgentID: op.spec.AgentID, OperationID: op.identity.OperationID, Session: op.label + "-browser"}
	var receipt *actionReceipt
	if browserReadTools[name] && op.browser != nil {
		receipt, err = journal.beginRead(ctx, id)
	} else {
		receipt, err = journal.begin(ctx, id)
	}
	if err != nil {
		return nil, err
	}
	confirmed := true
	defer func() {
		if op.nativeProxy != nil && !op.nativeProxy.pause() {
			confirmed = false
		}
		if !confirmed {
			op.markBrowserUnknown(receipt, chrome != nil)
		}
		if err := receipt.finish(confirmed); err != nil {
			op.markBrowserUnknown(receipt, chrome != nil)
			callErr = errors.Join(callErr, mcpproxy.ErrCleanupUnconfirmed, err)
		}
	}()
	if chrome != nil {
		reused = op.browser != nil
		return op.userChromeCallTimed(ctx, chrome, name, args, &confirmed, &timing)
	}
	if op.nativeBrowser == nil {
		op.nativeBrowser, err = op.manager.nativeBrowserFor(ctx, op.spec.AgentID)
		if err != nil {
			confirmed = !errors.Is(err, mcpproxy.ErrCleanupUnconfirmed)
			return nil, err
		}
	}
	if op.browser != nil {
		reused = true
	} else if op.nativeProxy == nil && op.manager.options.StateDirectory != "" && op.spec.WorkingDirectory != "" {
		session, fromPool, err := op.manager.checkoutAgentBrowser(ctx, op, op.nativeBrowser)
		if session != nil {
			op.browser, op.nativeProxy, op.agentBrowserSession = session.client, session.proxy, session
		}
		reused = fromPool
		if err != nil {
			confirmed = !errors.Is(err, mcpproxy.ErrCleanupUnconfirmed)
			return nil, err
		}
	}
	// Browser startup can succeed before binding the private CDP listener
	// fails. A later call must retry that listener, not dereference nil.
	if op.nativeProxy == nil {
		op.nativeProxy, err = openNativeCDPProxy(op.nativeBrowser.endpoint)
		if err != nil {
			return nil, err
		}
	}
	op.nativeProxy.resume()
	if op.browser == nil {
		op.browser, err = op.startBrowser(ctx, op.nativeProxy.endpoint, "active")
		if err != nil {
			confirmed = !errors.Is(err, mcpproxy.ErrCleanupUnconfirmed)
			return nil, err
		}
	}
	op.pages.targetID = ""
	result, err := op.requestBrowserTimed(ctx, name, args, &timing)
	if err == nil {
		op.pages.targetID = op.nativeProxy.solePage()
	}
	confirmed = !errors.Is(err, errOutcomeUnknown)
	if resuming {
		url, _ := op.pages.current()
		if err != nil || toolResultError(result) != nil || op.pages.targetID != op.pages.returnedID || takeoverOrigin(url) != op.pages.returnedOrigin {
			return nil, op.stopTakeoverResume()
		}
		op.pages.returnedID, op.pages.returnedOrigin = "", ""
	}
	if err == nil {
		result = op.annotateBotWall(result, botWallChannelAgentCDP, requestedURL)
	}
	return result, err
}

// userChromeCall drives the owner's own Chrome. Computer never launches or
// closes that browser; it owns only the Playwright child behind the extension,
// which later tasks of the same Agent reuse.
// A rejected token fails the call: it never falls back to the Agent profile.
func (op *operation) userChromeCall(ctx context.Context, chrome *browserConnection, name string, args json.RawMessage, confirmed *bool) (json.RawMessage, error) {
	return op.userChromeCallTimed(ctx, chrome, name, args, confirmed, nil)
}

func (op *operation) userChromeCallTimed(ctx context.Context, chrome *browserConnection, name string, args json.RawMessage, confirmed *bool, timing *browserCallTiming) (json.RawMessage, error) {
	if name == "browser_file_upload" && uploadsFiles(args) {
		if chrome.effectiveExtensionKind() == browserExtensionLinger {
			if op.manager.lingerFileAccessOff(chrome) {
				*confirmed = true
				return nil, lingerFileAccessError(chrome.effectiveLingerExtensionID(op.manager.env))
			}
		} else if data := chromeUserDataDirectory(op.manager.env); data != "" && extensionFileAccessOff(filepath.Join(data, chrome.Profile)) {
			*confirmed = true
			return nil, errUserChromeFileAccess
		}
	}
	var err error
	if op.browser == nil {
		session, err := op.manager.checkoutUserChrome(ctx, op, chrome)
		if session != nil {
			op.browser, op.userChromeSession = session.client, session
		}
		if err != nil {
			if errors.Is(err, errUserChromeDisconnected) {
				op.userChromeRejected.Store(true)
			}
			*confirmed = !errors.Is(err, mcpproxy.ErrCleanupUnconfirmed)
			return nil, err
		}
	}
	result, err := op.requestBrowserTimed(ctx, name, args, timing)
	outcomeUnknown := errors.Is(err, errOutcomeUnknown)
	*confirmed = !outcomeUnknown
	if op.userChromeSession != nil && op.userChromeSession.disconnectedByOwner.Load() {
		op.userChromeRejected.Store(true)
		dropErr := op.dropBrowserSession()
		// Action journal tracks whether the child process cleaned up; keep
		// errOutcomeUnknown in the returned error so MCP reports outcome=unknown.
		*confirmed = dropErr == nil
		// If the tool call already returned a completed result before the
		// disconnect arrived, preserve that receipt so callers do not retry
		// an already-applied side effect; the next call sees the disconnect.
		if err == nil && toolResultError(result) == nil {
			return result, nil
		}
		if outcomeUnknown {
			return nil, errors.Join(errUserChromeDisconnected, err, dropErr)
		}
		return nil, errors.Join(errUserChromeDisconnected, dropErr)
	}
	if op.browser != nil {
		if reason := op.browser.rejectionReason(); reason != "" {
			if reason == "grant_revoked" || reason == "profile_mismatch" {
				op.userChromeRejected.Store(true)
				if chrome.effectiveExtensionKind() == browserExtensionLinger {
					op.manager.markBrowserConnection(chrome, browserTokenInvalid, "The Linger Chrome extension rejected the session; reconnect Chrome.")
				}
				dropErr := op.dropBrowserSession()
				*confirmed = dropErr == nil
				if outcomeUnknown {
					return nil, errors.Join(errUserChromeRejected, err, dropErr)
				}
				return nil, errors.Join(errUserChromeRejected, dropErr)
			}
			// Transient extension failures (e.g. Chrome restarting or no open
			// window yet) drop only the relay without invalidating the grant.
			dropErr := op.dropBrowserSession()
			*confirmed = dropErr == nil
			if outcomeUnknown {
				return nil, errors.Join(errUserChromeTransient, err, dropErr)
			}
			return nil, errors.Join(errUserChromeTransient, dropErr)
		}
		if op.browser.isRelayClosed() {
			// The Chrome extension WebSocket closed (user clicked Stop or
			// Chrome restarted). Evict this single-use-ticket Playwright child
			// now so the next call spawns a fresh relay instead of retrying a
			// consumed ticket, while preserving this call's receipt/outcome.
			dropErr := op.dropBrowserSession()
			if dropErr != nil {
				*confirmed = false
				return result, errors.Join(err, dropErr)
			}
		}
	}
	failure := err
	if failure == nil {
		failure = toolResultError(result)
	}
	if failure != nil && strings.Contains(failure.Error(), "did not connect within") {
		if chrome.effectiveExtensionKind() == browserExtensionLinger {
			dropErr := op.dropBrowserSession()
			*confirmed = dropErr == nil
			return nil, errors.Join(errUserChromeTransient, dropErr)
		}
		op.userChromeRejected.Store(true)
		op.manager.markBrowserConnection(chrome, browserTokenInvalid, "The Playwright Extension rejected the saved token; reconnect the browser.")
		// Free the profile now: the owner's reconnect must not find it busy.
		return nil, errors.Join(errUserChromeRejected, op.dropBrowserSession())
	}
	if failure == nil && !op.userChromeVerified {
		op.userChromeVerified = true
		if chrome.State != browserConnected {
			op.manager.markBrowserConnection(chrome, browserConnected, "")
		}
	}
	if err == nil && failure == nil {
		navURL, _ := requestedNavigateURL(name, args)
		result = op.annotateBotWall(result, botWallChannelUserChrome, navURL)
	}
	return result, err
}

var errUserChromeFileAccess = codedError("BROWSER_FILE_ACCESS_DISABLED", "the user's Chrome does not let the Playwright Extension read local files, so no file was attached. Ask the user to open chrome://extensions/?id="+playwrightExtensionID+" and turn on Allow access to file URLs. Chrome then reloads the extension, which closes the file chooser, and saves the setting a few seconds later. After the user confirms, wait a few seconds, click the upload control again, and call browser_file_upload")

func lingerFileAccessError(extensionID string) error {
	if extensionID == "" {
		extensionID = PrimaryLingerExtensionID()
	}
	return codedError("BROWSER_FILE_ACCESS_DISABLED", "the user's Chrome does not let the Linger Chrome extension read local files, so no file was attached. Ask the user to open chrome://extensions/?id="+extensionID+" and turn on Allow access to file URLs. Chrome then reloads the extension, which closes the file chooser. After the user confirms, wait a few seconds, click the upload control again, and call browser_file_upload")
}

// uploadsFiles reports whether browser_file_upload arguments name files; a
// call without paths only cancels the file chooser. Ambiguous, noncanonical,
// or malformed payloads fail closed so extension file-access guards are not
// skipped.
func uploadsFiles(args json.RawMessage) bool {
	fields, err := permission.StrictJSONObject(args)
	if err != nil {
		return true
	}
	rawPaths, present, fieldErr := permission.StrictJSONField(fields, "paths")
	if fieldErr != nil {
		return true
	}
	if !present {
		return false
	}
	var paths []string
	if json.Unmarshal(rawPaths, &paths) != nil {
		return true
	}
	return len(paths) > 0
}

// holdBrowserCalls admits one browser call of this Operation at a time. The
// calls share op.browser, op.nativeBrowser, op.nativeProxy and the owner's
// Chrome session, which a call replaces when the owner connects mid-task.
func (op *operation) holdBrowserCalls(ctx context.Context) (func(), error) {
	op.browserCallsOnce.Do(func() { op.browserCalls = make(chan struct{}, 1) })
	select {
	case op.browserCalls <- struct{}{}:
		return func() { <-op.browserCalls }, nil
	case <-ctx.Done():
		// The wait's end is detail; the call classifies as not sent only.
		return nil, codedErrorf("COMPUTER_BUSY", "another browser call of this task was running until this call ended (%v): %w", ctx.Err(), errNotSent)
	}
}

// holdUserChromeProfile admits this Operation to its seat in the everyday
// Chrome profile for the rest of the task and returns the seat. It waits
// outside the browser lane: another task of the same Agent may hold the seat
// and wait for that lane.
func (op *operation) holdUserChromeProfile(ctx context.Context, chrome *browserConnection) (string, error) {
	op.profileMu.Lock()
	defer op.profileMu.Unlock()
	if op.releaseProfile != nil {
		return op.chromeSeat, nil
	}
	if op.live {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeoutCause(ctx, liveProfileWait, errBrowserBusy)
		defer cancel()
	}
	seat := userChromeSeatForConnection(op.manager.env, chrome, op.spec.AgentID)
	release, err := op.manager.acquireChromeProfile(ctx, seat)
	if err != nil {
		return "", err
	}
	op.releaseProfile, op.chromeSeat = release, seat
	return seat, nil
}

var errUserChromeRequired = codedError("BROWSER_CONNECTION_REQUIRED", "the user has not connected their everyday Chrome. Run `teamhub browser connect` to post a connection card for them in this chat, then end your turn; the card result wakes you when they connect or decline. Do not use another browser or tool instead, and never ask for the token in a message")

// resolveUserChrome returns the owner's connection for this call. It rereads
// the saved connection whenever this Operation has none, holds a rejected one,
// or observes a newer owner disconnect/replacement generation.
func (op *operation) resolveUserChrome(ctx context.Context) (*browserConnection, error) {
	op.connectMu.Lock()
	defer op.connectMu.Unlock()
	owner := browserOwner(op.spec.TenantID, op.spec.OwnerActorID)
	rejected := op.userChromeRejected.Load()
	disconnected := false
	if op.userChrome != nil && !rejected {
		if op.manager.ownerDisconnectGeneration(owner) == op.userChromeDisconnectGen {
			return op.userChrome, nil
		}
		// The owner disconnected or replaced their browser connection after
		// this Operation cached op.userChrome (even before its first browser
		// call). Drop any active session and re-read the authoritative state.
		op.userChromeRejected.Store(true)
		rejected = true
		disconnected = true
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	op.manager.browserMu.Lock()
	gen := op.manager.ownerDisconnectGeneration(owner)
	connection, err := op.manager.loadBrowserConnection(op.spec.TenantID, op.spec.OwnerActorID)
	skipped := op.manager.isBrowserConnectionSkipped(op.spec.TenantID, op.spec.OwnerActorID)
	op.manager.browserMu.Unlock()
	switch {
	case err != nil:
		return nil, errUserChromeRejected
	case connection == nil && op.userChrome == nil:
		if op.chromeRequired {
			if skipped {
				op.chromeRequired = false
				return nil, nil
			}
			return nil, errUserChromeRequired
		}
		return nil, nil
	case connection == nil && skipped:
		// The owner skipped Chrome after a broken token: end the rejected
		// relay and continue on the built-in local CDP browser.
		if err := op.dropBrowserSession(); err != nil {
			return nil, err
		}
		op.userChrome = nil
		op.userChromeVerified = false
		op.userChromeRejected.Store(false)
		op.chromeRequired = false
		return nil, nil
	// Each configure writes a new ConfiguredAt, even with the same token;
	// a verdict on the old one does not.
	case connection == nil && disconnected:
		if dropErr := op.dropBrowserSession(); dropErr != nil {
			return nil, errors.Join(errUserChromeDisconnected, dropErr)
		}
		return nil, errUserChromeDisconnected
	case connection == nil, connection.State == browserTokenInvalid,
		rejected && op.userChrome != nil && !connection.ConfiguredAt.After(op.userChrome.ConfiguredAt):
		return nil, errUserChromeRejected
	}
	// The owner connected: end the session this Operation ran before, either
	// the rejected relay or the Agent profile, and verify the new connection
	// on its first call.
	if err := op.dropBrowserSession(); err != nil {
		return nil, err
	}
	op.userChromeVerified = false
	op.userChromeRejected.Store(false)
	op.chromeRequired = false
	op.userChrome = connection
	op.userChromeDisconnectGen = gen
	return connection, nil
}

// dropBrowserSession ends this Operation's Playwright child and frees the
// everyday Chrome profile, so the owner can reconnect while the task waits.
// An everyday Chrome session leaves the shared table and stops; this task
// keeps its handle until the stop is confirmed, so cleanup retries reach it.
// The profile is freed even when the child does not confirm its exit.
func (op *operation) dropBrowserSession() error {
	var err error
	if session := op.userChromeSession; session != nil {
		if err = op.manager.releaseUserChrome(session, false); err == nil {
			op.browser, op.userChromeSession = nil, nil
			op.mu.Lock()
			userUnknown := op.browserUnknownUser
			op.mu.Unlock()
			if userUnknown {
				err = op.settleBrowserUnknown()
			}
		}
	} else if session := op.agentBrowserSession; session != nil {
		if err = op.manager.releaseAgentBrowser(session, false); err == nil {
			op.browser, op.nativeProxy, op.agentBrowserSession = nil, nil, nil
		}
	} else if err = op.browser.close(); err == nil {
		// A child whose exit is unconfirmed stays for the cleanup retries.
		op.browser = nil
	}
	op.releaseChromeProfile()
	return err
}

// releaseChromeProfile passes the everyday Chrome profile this task holds,
// if any, to the next task or Live call.
func (op *operation) releaseChromeProfile() {
	op.profileMu.Lock()
	defer op.profileMu.Unlock()
	if op.releaseProfile != nil {
		op.releaseProfile()
		op.releaseProfile, op.chromeSeat = nil, ""
	}
}

var errUserChromeRejected = codedError("BROWSER_CONNECTION_INVALID", "the saved connection to the user's Chrome no longer works. Run `teamhub browser connect` to ask them to reconnect through a chat card, then end your turn. Do not use another browser or tool instead, and never ask for the token in a message")

var errBrowserRouteHumanlike = wrapErrorCode(errors.New("COMPUTER_ROUTE_HUMANLIKE"), "COMPUTER_ROUTE_HUMANLIKE")

// BrowserCallNotRun names a browser call that never ran because the owner's
// Chrome is not connected, was disconnected, its saved connection no longer
// works, the extension did not connect in time, another task or call holds it,
// the target domain is routed to zero-CDP humanlike browsing or in cooldown,
// or the Computer has no browser to drive; "" for any other failure or when
// the action's outcome is unknown.
func BrowserCallNotRun(err error) string {
	if errors.Is(err, errOutcomeUnknown) {
		return ""
	}
	var commandErr *BrowserCommandError
	if errors.As(err, &commandErr) && commandErr.Code == "BROWSER_UNAVAILABLE" {
		return "browser_unavailable"
	}
	switch {
	case errors.Is(err, errBrowserBusy):
		return "browser_busy"
	case errors.Is(err, errUserChromeRequired):
		return "browser_connection_required"
	case errors.Is(err, errUserChromeRejected):
		return "browser_connection_invalid"
	case errors.Is(err, errUserChromeDisconnected):
		return "browser_disconnected"
	case errors.Is(err, errUserChromeTransient):
		return "browser_connection_failed"
	case errors.Is(err, errBrowserRouteHumanlike):
		return "browser_route_humanlike"
	case errors.Is(err, errBrowserSiteCooldown):
		return "browser_site_cooldown"
	case errors.Is(err, errNoManagedBrowser):
		return "browser_unavailable"
	}
	return ""
}

// acquireChromeProfile admits a task to one seat in an everyday Chrome
// profile; see userChromeSeat.
func (m *Manager) acquireChromeProfile(ctx context.Context, seat string) (func(), error) {
	m.mu.Lock()
	slot := m.chromeProfiles[seat]
	if slot == nil {
		slot = make(chan struct{}, 1)
		m.chromeProfiles[seat] = slot
	}
	m.mu.Unlock()
	waitCtx, cancel := context.WithTimeout(ctx, profileWait)
	defer cancel()
	retry := time.NewTicker(profileRetry)
	defer retry.Stop()
	for {
		select {
		case slot <- struct{}{}:
			return releaseOnce(slot), nil
		default:
		}
		// A Live call between turns gives the seat up to a task.
		m.releaseIdleLiveChrome(seat)
		select {
		case slot <- struct{}{}:
			return releaseOnce(slot), nil
		case <-retry.C:
		case <-waitCtx.Done():
			if ctx.Err() != nil {
				return nil, context.Cause(ctx)
			}
			return nil, errBrowserBusy
		}
	}
}

// tryChromeProfile admits a caller only when no task holds the whole
// profile, as it does while the extension keeps one client.
func (m *Manager) tryChromeProfile(profile string) (func(), bool) {
	m.mu.Lock()
	slot := m.chromeProfiles[profile]
	if slot == nil {
		slot = make(chan struct{}, 1)
		m.chromeProfiles[profile] = slot
	}
	m.mu.Unlock()
	select {
	case slot <- struct{}{}:
		return releaseOnce(slot), true
	default:
	}
	m.releaseIdleLiveChrome(profile)
	select {
	case slot <- struct{}{}:
		return releaseOnce(slot), true
	default:
		return nil, false
	}
}

// releaseOnce frees a profile slot exactly once. Concurrent cleanup retries
// may both release an Operation; a second receive would block forever.
func releaseOnce(slot chan struct{}) func() {
	var once sync.Once
	return func() { once.Do(func() { <-slot }) }
}

// unavailableComputerTools keeps the computer server bound when the desktop
// driver is missing, so the Agent sees why instead of a missing server.
func unavailableComputerTools() []tool {
	return []tool{{Name: checkPermissionsTool, Description: "Report why desktop control is unavailable on this Computer. Browser and file tools do not need it.", InputSchema: schema(map[string]any{})}}
}

func (op *operation) computerUnavailable() error {
	return codedError("COMPUTER_UNAVAILABLE", "desktop control is unavailable on this Computer; browser and file tools still work. "+op.computerErr.Error())
}

// dropExitedBrowser forgets an Agent Chrome that exited, closed by the user
// or crashed, with this task's Playwright child and CDP proxy, which point at
// its dead port, so the call starts the browser again. Nothing still runs in
// a Chrome that exited, so an earlier unknown browser action is settled.
func (op *operation) dropExitedBrowser() error {
	if op.nativeBrowser == nil {
		return nil
	}
	select {
	case <-op.nativeBrowser.done:
	default:
		return nil
	}
	if session := op.agentBrowserSession; session != nil {
		if err := op.manager.releaseAgentBrowser(session, false); err != nil {
			return err
		}
		op.browser, op.nativeProxy, op.agentBrowserSession = nil, nil, nil
	} else {
		if err := op.browser.close(); err != nil {
			return err
		}
		op.browser = nil
		if op.nativeProxy != nil {
			// Commands that were pending when Chrome exited can no longer run.
			_ = op.nativeProxy.close()
			op.nativeProxy = nil
		}
	}
	op.nativeBrowser = nil
	return op.settleBrowserUnknown()
}

// closeNativeProxy stops relaying commands to the Agent Chrome. A command
// still pending there belongs to the browser action already recorded as
// unknown, which settleBrowserUnknown then settles by stopping that Chrome.
func (op *operation) closeNativeProxy() error {
	if op.nativeProxy == nil {
		return nil
	}
	err := op.nativeProxy.close()
	op.mu.Lock()
	unknown := op.browserUnknown != nil
	op.mu.Unlock()
	if unknown {
		return nil
	}
	return err
}

// markBrowserUnknown records a browser action whose outcome is unknown and
// which browser ran it, since each is settled differently.
func (op *operation) markBrowserUnknown(receipt *actionReceipt, userChrome bool) {
	op.mu.Lock()
	op.browserUnknown, op.browserUnknownUser = receipt, userChrome
	op.mu.Unlock()
}

// settleBrowserUnknown completes a browser action whose outcome is unknown,
// which otherwise blocks later calls to the same Agent browser or everyday
// Chrome seat, and desktop input that needs the front window or the clipboard. Only a stopped
// sender proves that none of its commands still runs. For the Agent Chrome
// this stops that browser; the next call starts it again with the same
// profile. The owner's everyday Chrome is never stopped: its action settles
// once this task's Playwright child, the only sender, has confirmed its exit.
func (op *operation) settleBrowserUnknown() error {
	op.mu.Lock()
	receipt, userChrome := op.browserUnknown, op.browserUnknownUser
	op.mu.Unlock()
	if receipt == nil {
		return nil
	}
	if op.userChromeSession != nil || !userChrome && op.nativeBrowser == nil {
		return mcpproxy.ErrCleanupUnconfirmed
	}
	if !userChrome {
		if err := op.manager.stopNativeBrowser(op.spec.AgentID, op.nativeBrowser); err != nil {
			return errors.Join(mcpproxy.ErrCleanupUnconfirmed, err)
		}
	}
	if err := receipt.finish(true); err != nil {
		return errors.Join(mcpproxy.ErrCleanupUnconfirmed, err)
	}
	op.mu.Lock()
	op.browserUnknown = nil
	op.mu.Unlock()
	return nil
}

// retryCleanup retries retained Operations whose earlier cleanup had no
// receipt. Only their original transports can confirm it.
func (m *Manager) retryCleanup() {
	m.mu.Lock()
	var retained []*operation
	for op := range m.operations {
		op.mu.Lock()
		// Every browser call starts a retry; one retry per Operation at a
		// time touches its transports.
		closing := op.closing && op.cleanupFinished && !op.retrying
		if closing {
			op.retrying = true
		}
		op.mu.Unlock()
		if closing {
			retained = append(retained, op)
		}
	}
	m.mu.Unlock()
	_ = m.retryStrayUserChrome()
	_ = m.retryStrayAgentBrowser()
	for _, op := range retained {
		op.retryClose()
	}
}

// retryClose retries one retained Operation's cleanup.
func (op *operation) retryClose() {
	defer func() { op.mu.Lock(); op.retrying = false; op.mu.Unlock() }()
	// A recovered Cua session alone does not confirm that the original
	// browser helper or its CDP transport has stopped.
	var browserErr error
	var proxyErr error
	if op.userChromeSession != nil {
		// The everyday Chrome session owns op.browser.
		if browserErr = op.userChromeSession.close(); browserErr == nil {
			op.browser, op.userChromeSession = nil, nil
			op.releaseChromeProfile()
		}
		proxyErr = op.closeNativeProxy()
	} else if op.agentBrowserSession != nil {
		// The pooled Agent Chrome session owns both op.browser and op.nativeProxy.
		// Evict it from the shared pool before closing so a session whose earlier
		// close failed never leaves inUse=true blocking future reuse.
		if browserErr = op.manager.releaseAgentBrowser(op.agentBrowserSession, false); browserErr == nil {
			op.browser, op.nativeProxy, op.agentBrowserSession = nil, nil, nil
		}
	} else {
		browserErr = op.browser.close()
		proxyErr = op.closeNativeProxy()
	}
	op.preview.close()
	cleanupErr := errors.Join(op.browserCatalog.close(), browserErr, proxyErr)
	if op.cua != nil {
		cleanupErr = errors.Join(cleanupErr, op.cua.close())
	}
	cleanupErr = errors.Join(cleanupErr, op.closeLinux())
	if cleanupErr == nil {
		cleanupErr = op.settleBrowserUnknown()
	}
	if cleanupErr == nil {
		op.releaseDirectories()
	}
}

// snapshotLink matches the file link Playwright MCP prints in place of the
// page snapshot after an action: the line right under the Snapshot heading.
var snapshotLink = regexp.MustCompile(`### Snapshot\n- \[Snapshot\]\(([^)\n]+\.yml)\)`)

// requestBrowserTimed calls one Playwright tool. After an action, Playwright
// saves the page snapshot to a file and links it. The result carries the
// snapshot itself instead, so the model sees the changed page without
// spending a call on browser_snapshot.
func (op *operation) activeBrowserOutput() string {
	if op.userChromeSession != nil {
		return op.userChromeSession.output
	}
	if op.agentBrowserSession != nil {
		return op.agentBrowserSession.output
	}
	return op.browserOutput()
}

func (op *operation) requestBrowserTimed(ctx context.Context, name string, args json.RawMessage, timing *browserCallTiming) (json.RawMessage, error) {
	stdioStarted := time.Now()
	result, err := op.browser.request(ctx, "tools/call", map[string]any{"name": name, "arguments": args})
	if timing != nil {
		timing.stdioMs = time.Since(stdioStarted).Milliseconds()
	}
	if err != nil {
		return result, err
	}
	output := op.activeBrowserOutput()
	inlineStarted := time.Now()
	hadLink := strings.Contains(string(result), "[Snapshot](")
	result = inlineSnapshot(result, op.spec.WorkingDirectory, output)
	if timing != nil {
		timing.diskInlineMs = time.Since(inlineStarted).Milliseconds()
		timing.snapshotBytes = len(result)
		timing.inlineSkippedDisk = !hadLink
	}
	op.pages.observe(result)
	return result, nil
}

// inlineSnapshot replaces a snapshot link with the file's text and removes
// the file. Only a regular file directly inside output qualifies.
func inlineSnapshot(result json.RawMessage, workspace, output string) json.RawMessage {
	if !strings.Contains(string(result), "[Snapshot](") {
		return result
	}
	var reply map[string]any
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	content, _ := reply["content"].([]any)
	for _, item := range content {
		part, _ := item.(map[string]any)
		text, ok := part["text"].(string)
		if !ok {
			continue
		}
		part["text"] = snapshotLink.ReplaceAllStringFunc(text, func(link string) string {
			path := filepath.Join(workspace, filepath.FromSlash(snapshotLink.FindStringSubmatch(link)[1]))
			if filepath.Dir(path) != filepath.Clean(output) {
				return link
			}
			if info, err := os.Lstat(path); err != nil || !info.Mode().IsRegular() {
				return link
			}
			data, err := os.ReadFile(path)
			if err != nil {
				return link
			}
			_ = os.Remove(path)
			return "### Snapshot\n```yaml\n" + strings.TrimRight(string(data), "\n") + "\n```"
		})
	}
	encoded, _ := json.Marshal(reply)
	return encoded
}

const (
	botWallChannelAgentCDP     = "agent_cdp"
	botWallChannelUserChrome   = "user_chrome_extension"
	botWallChannelAgentBrowser = "agent_browser"
)

// botWallSignal identifies an anti-bot or challenge wall matched strictly by
// structured URL host/path markers (never by natural-language page prose).
type botWallSignal struct {
	Detected          bool   `json:"detected"`
	Family            string `json:"family"`
	Channel           string `json:"channel"`
	RecommendedRoute  string `json:"recommended_route"`
	RecommendedAction string `json:"recommended_action"`
	UpgradeAvailable  bool   `json:"upgrade_available,omitempty"`
}

var inlineHTTPURL = regexp.MustCompile(`https?://[^\s"'<>)\]]+`)

func newBotWallSignal(family, channel string) *botWallSignal {
	if channel == botWallChannelUserChrome {
		return &botWallSignal{
			Detected:          true,
			Family:            family,
			Channel:           botWallChannelUserChrome,
			RecommendedRoute:  "user_chrome_in_place",
			RecommendedAction: "report_blocker_or_upgrade",
			UpgradeAvailable:  true,
		}
	}
	return &botWallSignal{
		Detected:          true,
		Family:            family,
		Channel:           botWallChannelAgentCDP,
		RecommendedRoute:  domainRouteHumanlike,
		RecommendedAction: "switch_to_humanlike",
	}
}

// detectBotWall inspects pageURL (or the Page URL line in snapshotYAML) and
// structured iframe URLs in snapshotYAML for deterministic anti-bot challenge
// endpoints.
func detectBotWall(pageURL string, snapshotYAML string) *botWallSignal {
	return detectBotWallForChannel(pageURL, snapshotYAML, botWallChannelAgentCDP)
}

func detectBotWallForChannel(rawURL, snapshotYAML, channel string) *botWallSignal {
	return detectBotWallForChannelWithFrameURLs(rawURL, snapshotYAML, nil, channel)
}

func detectBotWallForChannelWithFrameURLs(rawURL, snapshotYAML string, frameURLs []string, channel string) *botWallSignal {
	observedURL := strings.TrimSpace(rawURL)
	if observedURL == "" && snapshotYAML != "" {
		if match := pageURL.FindStringSubmatch(snapshotYAML); match != nil {
			observedURL = strings.TrimSpace(match[1])
		}
	}
	if family := classifyBotWallURL(observedURL); family != "" {
		return newBotWallSignal(family, channel)
	}
	for _, iframeURL := range extractSnapshotIframeURLs(observedURL, snapshotYAML) {
		if family := classifyBotWallURL(iframeURL); family != "" {
			return newBotWallSignal(family, channel)
		}
	}
	if len(frameURLs) > 0 {
		var base *url.URL
		if observedURL != "" {
			base, _ = url.Parse(observedURL)
		}
		for _, rawFrameURL := range frameURLs {
			href := strings.TrimSpace(rawFrameURL)
			if href == "" {
				continue
			}
			resolvedURL := href
			if base != nil {
				if resolved, err := base.Parse(href); err == nil {
					resolvedURL = resolved.String()
				}
			}
			if family := classifyBotWallURL(resolvedURL); family != "" {
				return newBotWallSignal(family, channel)
			}
		}
	}
	return nil
}

func hostMatches(host, domain string) bool {
	return host == domain || strings.HasSuffix(host, "."+domain)
}

func pathHasPrefixSegment(path, prefix string) bool {
	trimmed := strings.TrimSuffix(prefix, "/")
	return path == trimmed || strings.HasPrefix(path, trimmed+"/")
}

func isTaobaoCommerceHost(host string) bool {
	return hostMatches(host, "taobao.com") ||
		hostMatches(host, "tmall.com") ||
		hostMatches(host, "1688.com") ||
		hostMatches(host, "goofish.com") ||
		hostMatches(host, "alibaba.com")
}

func isAliyunWAFPath(path string) bool {
	return strings.Contains(path, "/baxia") ||
		strings.Contains(path, "/ncpc") ||
		strings.Contains(path, "/nocaptcha") ||
		strings.Contains(path, "/waf_verify") ||
		strings.Contains(path, "/punish")
}

func classifyBotWallURL(rawURL string) string {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return ""
	}
	scheme := strings.ToLower(parsed.Scheme)
	if (scheme != "http" && scheme != "https") || parsed.Host == "" {
		return ""
	}
	host := strings.ToLower(parsed.Hostname())
	path := strings.ToLower(parsed.Path)
	switch {
	case hostMatches(host, "challenges.cloudflare.com") ||
		pathHasPrefixSegment(path, "/cdn-cgi/challenge-platform"):
		return "cloudflare"
	case isGoogleHost(host) && pathHasPrefixSegment(path, "/sorry"):
		return "google"
	case hostMatches(host, "captcha-delivery.com"):
		return "datadome"
	case hostMatches(host, "captcha.px-cdn.net") || pathHasPrefixSegment(path, "/px/captcha"):
		return "perimeterx"
	case pathHasPrefixSegment(path, "/_sec/cp_challenge"):
		return "akamai"
	case hostMatches(host, "geetest.com"):
		return "geetest"
	case hostMatches(host, "captcha.qcloud.com") || hostMatches(host, "captcha.gtimg.com"):
		return "tencent_captcha"
	case hostMatches(host, "dun.163.com") ||
		hostMatches(host, "dun.163yun.com") ||
		host == "acstatic-dun.126.net" ||
		hostMatches(host, "dun.126.net"):
		return "netease_yidun"
	case host == "sec.taobao.com" ||
		host == "sec.tmall.com" ||
		(isTaobaoCommerceHost(host) && (pathHasPrefixSegment(path, "/_____tmd_____/punish") ||
			pathHasPrefixSegment(path, "/punish") ||
			pathHasPrefixSegment(path, "/secdev/") ||
			pathHasPrefixSegment(path, "/iv/") ||
			pathHasPrefixSegment(path, "/member/login_unusual.htm"))):
		return "taobao_verify"
	case host == "cf.aliyun.com" ||
		host == "ynuf.aliapp.org" ||
		((hostMatches(host, "aliyun.com") || hostMatches(host, "alicdn.com")) && isAliyunWAFPath(path)) ||
		pathHasPrefixSegment(path, "/_____tmd_____/punish"):
		return "aliyun_waf"
	case hostMatches(host, "xiaohongshu.com") && isXiaohongshuChallenge(path, parsed.RawQuery):
		return "xiaohongshu_verify"
	default:
		return ""
	}
}

func isXiaohongshuChallenge(path, rawQuery string) bool {
	if pathHasPrefixSegment(path, "/website-login/captcha") ||
		pathHasPrefixSegment(path, "/web-login/captcha") ||
		pathHasPrefixSegment(path, "/website-login/error") ||
		pathHasPrefixSegment(path, "/web-login/error") ||
		pathHasPrefixSegment(path, "/website-login/security") ||
		pathHasPrefixSegment(path, "/web-login/security") ||
		pathHasPrefixSegment(path, "/website-login/verify") ||
		pathHasPrefixSegment(path, "/web-login/verify") ||
		pathHasPrefixSegment(path, "/captcha") {
		return true
	}
	if (pathHasPrefixSegment(path, "/website-login") || pathHasPrefixSegment(path, "/web-login")) && rawQuery != "" {
		query, err := url.ParseQuery(rawQuery)
		if err == nil && (query.Has("verifyType") || query.Has("verifyUuid")) {
			return true
		}
	}
	return false
}

func isGoogleHost(host string) bool {
	if host == "" {
		return false
	}
	etld1, err := publicsuffix.EffectiveTLDPlusOne(host)
	if err != nil {
		return false
	}
	return strings.HasPrefix(etld1, "google.")
}

func isSnapshotIframeLine(trimmed string) bool {
	if strings.HasPrefix(trimmed, "- iframe") {
		if len(trimmed) == len("- iframe") {
			return true
		}
		next := trimmed[len("- iframe")]
		return next == ' ' || next == '[' || next == '"' || next == '\'' || next == ':'
	}
	return strings.HasPrefix(trimmed, "- 'iframe ") || strings.HasPrefix(trimmed, "- 'iframe[")
}

// extractSnapshotIframeURLs collects structured URLs attached to iframe nodes
// in a Playwright YAML snapshot (the iframe's own line and its direct `- /url:`
// attribute child before any nested elements) without inspecting hyperlinks or
// text inside iframe descendants.
func extractSnapshotIframeURLs(baseURL, snapshotYAML string) []string {
	if snapshotYAML == "" {
		return nil
	}
	var base *url.URL
	if baseURL != "" {
		if parsed, err := url.Parse(baseURL); err == nil {
			base = parsed
		}
	}
	var urls []string
	iframeIndent := -1
	expectDirectIframeAttr := false
	for _, line := range strings.Split(snapshotYAML, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		indent := len(line) - len(strings.TrimLeft(line, " "))
		if iframeIndent >= 0 && indent <= iframeIndent {
			iframeIndent = -1
			expectDirectIframeAttr = false
		}
		if isSnapshotIframeLine(trimmed) {
			iframeIndent = indent
			expectDirectIframeAttr = true
			urls = append(urls, inlineHTTPURL.FindAllString(trimmed, -1)...)
			continue
		}
		if iframeIndent < 0 || !expectDirectIframeAttr {
			continue
		}
		if indent != iframeIndent+2 || !strings.HasPrefix(trimmed, "- /") {
			expectDirectIframeAttr = false
			continue
		}
		if strings.HasPrefix(trimmed, "- /url:") {
			href := strings.TrimSpace(strings.TrimPrefix(trimmed, "- /url:"))
			if strings.HasPrefix(href, `"`) {
				href, _ = quotedPrefix(href)
			} else if len(href) >= 2 && href[0] == '\'' && href[len(href)-1] == '\'' {
				href = strings.ReplaceAll(href[1:len(href)-1], "''", "'")
			}
			if href != "" {
				if base != nil {
					if resolved, err := base.Parse(href); err == nil {
						urls = append(urls, resolved.String())
						continue
					}
				}
				urls = append(urls, href)
			}
		}
	}
	return urls
}

// challengeProviderSites lists third-party WAF and CAPTCHA provider
// registrable domains that must never be recorded as a target site in Domain
// Route Memory when a page redirects onto their challenge host.
var challengeProviderSites = map[string]bool{
	"cloudflare.com":       true,
	"aliyun.com":           true,
	"alicdn.com":           true,
	"aliapp.org":           true,
	"captcha-delivery.com": true,
	"px-cdn.net":           true,
	"geetest.com":          true,
	"qcloud.com":           true,
	"gtimg.com":            true,
	"163.com":              true,
	"163yun.com":           true,
	"126.net":              true,
}

func isChallengeProviderSite(site string) bool {
	return challengeProviderSites[site]
}

func requestedNavigateURL(name string, args json.RawMessage) (string, error) {
	if name != "browser_navigate" && name != "browser_tabs" {
		return "", nil
	}
	fields, err := permission.StrictJSONObject(args)
	if err != nil {
		return "", codedErrorf("COMPUTER_BROWSER_REFUSED", "invalid %s arguments: %w", name, errNotSent)
	}
	if name == "browser_tabs" {
		rawAction, present, fieldErr := permission.StrictJSONField(fields, "action")
		if fieldErr != nil {
			return "", codedErrorf("COMPUTER_BROWSER_REFUSED", "invalid %s arguments: %w", name, errNotSent)
		}
		if !present {
			return "", nil
		}
		action, ok := permission.StrictJSONString(rawAction)
		if !ok {
			return "", codedErrorf("COMPUTER_BROWSER_REFUSED", "invalid %s arguments: %w", name, errNotSent)
		}
		if action != "new" {
			return "", nil
		}
	}
	rawURL, present, fieldErr := permission.StrictJSONField(fields, "url")
	if fieldErr != nil {
		return "", codedErrorf("COMPUTER_BROWSER_REFUSED", "invalid %s arguments: %w", name, errNotSent)
	}
	if !present {
		return "", nil
	}
	target, ok := permission.StrictJSONString(rawURL)
	if !ok {
		return "", codedErrorf("COMPUTER_BROWSER_REFUSED", "invalid %s arguments: %w", name, errNotSent)
	}
	return strings.TrimSpace(target), nil
}

func (op *operation) getLastBrowserURL() string {
	if op == nil {
		return ""
	}
	op.mu.Lock()
	defer op.mu.Unlock()
	return op.lastBrowserURL
}

func (op *operation) updateLastBrowserURL(rawURL string) {
	if op == nil {
		return
	}
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return
	}
	site := siteOf(trimmed)
	if site == "" {
		return
	}
	op.mu.Lock()
	if isChallengeProviderSite(site) {
		op.lastBrowserURL = ""
	} else {
		op.lastBrowserURL = trimmed
	}
	op.mu.Unlock()
}

// resolveBotWallRecordURL picks the target site URL to record in Domain Route
// Memory and surface in recovery hints without poisoning third-party challenge
// provider domains.
func resolveBotWallRecordURL(observedURL, requestedURL, lastURL string) string {
	obsURL := strings.TrimSpace(observedURL)
	reqURL := strings.TrimSpace(requestedURL)
	prevURL := strings.TrimSpace(lastURL)

	obsSite := siteOf(obsURL)
	obsValid := obsSite != "" && !isChallengeProviderSite(obsSite)

	reqSite := siteOf(reqURL)
	reqValid := reqSite != "" && !isChallengeProviderSite(reqSite)

	if reqValid && (!obsValid || reqSite != obsSite) {
		return reqURL
	}
	if obsValid {
		return obsURL
	}
	if reqURL == "" {
		if prevSite := siteOf(prevURL); prevSite != "" && !isChallengeProviderSite(prevSite) {
			return prevURL
		}
	}
	return ""
}

// annotateBotWall attaches _meta.bot_wall and a channel-aware recovery hint
// when any non-error browser response containing a Page URL or Snapshot hits a
// bot wall. On agent_cdp, it also persists the originating domain in Domain
// Route Memory for direct zero-CDP routing on future runs.
func (op *operation) annotateBotWall(result json.RawMessage, channel, requestedURL string) json.RawMessage {
	if !bytes.Contains(result, []byte("- Page URL:")) && !bytes.Contains(result, []byte("### Snapshot")) && !bytes.Contains(result, []byte(`"frameURLs"`)) {
		if requestedURL != "" && toolResultError(result) == nil {
			op.updateLastBrowserURL(requestedURL)
		}
		return result
	}
	lastURL := op.getLastBrowserURL()
	annotated, signal, observedURL, recordURL, isErr := annotateBotWallForChannelMode(result, channel, requestedURL, lastURL, op != nil && op.live)
	if isErr {
		return result
	}
	if signal == nil {
		if observedURL != "" {
			op.updateLastBrowserURL(observedURL)
		} else if requestedURL != "" {
			op.updateLastBrowserURL(requestedURL)
		}
		return annotated
	}
	if recordURL != "" {
		op.updateLastBrowserURL(recordURL)
		op.recordBotWallSite(recordURL)
	}
	if channel == botWallChannelAgentCDP && recordURL != "" && op != nil && op.manager != nil {
		_ = op.manager.RecordDomainRoute(op.spec.TenantID, op.spec.OwnerActorID, recordURL, domainRouteHumanlike, "bot_wall:"+signal.Family)
	}
	return annotated
}

const liveBotWallFallbackHint = "COMPUTER_BOT_WALL: this page hit an anti-bot or verification check. Stop interacting with this page, tell the user, and wait for them to take over on their desktop; do not retry, replay, or start a background task."

func annotateBotWallForChannelMode(result json.RawMessage, channel, requestedURL, lastURL string, live bool) (json.RawMessage, *botWallSignal, string, string, bool) {
	var reply map[string]any
	if json.Unmarshal(result, &reply) != nil {
		return result, nil, "", "", false
	}
	if isErr, _ := reply["isError"].(bool); isErr {
		return result, nil, "", "", true
	}
	content, _ := reply["content"].([]any)
	var combined strings.Builder
	for _, item := range content {
		part, _ := item.(map[string]any)
		if part["type"] == "text" {
			if text, ok := part["text"].(string); ok {
				combined.WriteString(text)
				combined.WriteByte('\n')
			}
		}
	}
	text := combined.String()
	observedURL := ""
	if match := pageURL.FindStringSubmatch(text); match != nil {
		observedURL = strings.TrimSpace(match[1])
	}
	var metaFrameURLs []string
	if rawMeta, ok := reply["_meta"].(map[string]any); ok {
		if rawURLs, ok := rawMeta["frameURLs"].([]any); ok {
			metaFrameURLs = make([]string, 0, len(rawURLs))
			for _, entry := range rawURLs {
				if s, ok := entry.(string); ok && strings.TrimSpace(s) != "" {
					metaFrameURLs = append(metaFrameURLs, s)
				}
			}
		}
	}
	signal := detectBotWallForChannelWithFrameURLs(observedURL, text, metaFrameURLs, channel)
	if signal == nil {
		return result, nil, observedURL, "", false
	}
	recordURL := resolveBotWallRecordURL(observedURL, requestedURL, lastURL)
	launchURLsArg := "[homeURL]"
	homeURLCall := "await ui.humanPage(homeURL)"
	if recordURL != "" {
		if home := homeURLFor(recordURL); home != "" {
			launchURLsArg = fmt.Sprintf("[%q]", home)
			homeURLCall = fmt.Sprintf("await ui.humanPage(%q)", home)
		}
	}
	meta, _ := reply["_meta"].(map[string]any)
	if meta == nil {
		meta = map[string]any{}
	}
	meta["bot_wall"] = signal
	reply["_meta"] = meta
	var hint string
	if live {
		// Older TeamHub builds ignore _meta.bot_wall and read only content text,
		// so Live calls still receive a short stop-and-wait-for-user fallback
		// without ui_exec scripts, URLs, or background-task instructions.
		hint = liveBotWallFallbackHint
	} else if channel == botWallChannelUserChrome {
		if observedURL != "" {
			hint = fmt.Sprintf("COMPUTER_BOT_WALL: detected %s challenge in the user's connected Chrome (%s). Prefer calling ui.computer.report_blocker({kind: \"captcha\", url: %q}) so the user can pass this check in place in their current Chrome tab, or offer to upgrade this domain to the zero-CDP anti-bot browser with %s (ui.computer.launch_app({agent_browser: true, urls: %s}), which remembers the domain for future visits).", signal.Family, observedURL, observedURL, homeURLCall, launchURLsArg)
		} else {
			hint = fmt.Sprintf("COMPUTER_BOT_WALL: detected %s challenge in the user's connected Chrome. Prefer calling ui.computer.report_blocker({kind: \"captcha\", url}) so the user can pass this check in place in their current Chrome tab, or offer to upgrade this domain to the zero-CDP anti-bot browser with %s (ui.computer.launch_app({agent_browser: true, urls: %s}), which remembers the domain for future visits).", signal.Family, homeURLCall, launchURLsArg)
		}
	} else {
		switch {
		case observedURL != "" && recordURL != "":
			hint = fmt.Sprintf("COMPUTER_BOT_WALL: detected %s challenge on local CDP browser (%s). This domain has been remembered for humanlike-browse; switch to %s (ui.computer.launch_app({agent_browser: true, urls: %s})) or call ui.computer.report_blocker({kind: \"captcha\", url: %q}).", signal.Family, observedURL, homeURLCall, launchURLsArg, observedURL)
		case observedURL != "":
			hint = fmt.Sprintf("COMPUTER_BOT_WALL: detected %s challenge on local CDP browser (%s). Switch to humanlike-browse with %s (ui.computer.launch_app({agent_browser: true, urls: %s})) or call ui.computer.report_blocker({kind: \"captcha\", url: %q}).", signal.Family, observedURL, homeURLCall, launchURLsArg, observedURL)
		default:
			hint = fmt.Sprintf("COMPUTER_BOT_WALL: detected %s challenge on local CDP browser. Switch to humanlike-browse with %s (ui.computer.launch_app({agent_browser: true, urls: %s})) or call ui.computer.report_blocker({kind: \"captcha\", url}).", signal.Family, homeURLCall, launchURLsArg)
		}
	}
	reply["content"] = append(content, map[string]any{"type": "text", "text": hint})
	encoded, err := json.Marshal(reply)
	if err != nil {
		return result, signal, observedURL, recordURL, false
	}
	return encoded, signal, observedURL, recordURL, false
}

func normalizeAddressBarCandidate(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.ContainsAny(trimmed, " \t\r\n") {
		return ""
	}
	if !strings.Contains(trimmed, "://") {
		hostPart, _, _ := strings.Cut(trimmed, "/")
		if !strings.Contains(hostPart, ".") {
			return ""
		}
		trimmed = "https://" + trimmed
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || !webAddress(parsed) {
		return ""
	}
	return trimmed
}

func isBrowserAddressBarRole(role string) bool {
	switch role {
	case "AXTextField", "AXComboBox", "Edit", "ComboBox":
		return true
	default:
		return false
	}
}

func elementIndexString(elIndex *int, token string) string {
	if elIndex != nil && *elIndex >= 0 {
		return fmt.Sprintf("%d", *elIndex)
	}
	if _, suffix, ok := strings.Cut(token, ":"); ok && suffix != "" {
		allDigits := true
		for i := range len(suffix) {
			if suffix[i] < '0' || suffix[i] > '9' {
				allDigits = false
				break
			}
		}
		if allDigits {
			return suffix
		}
	}
	return ""
}

func hasLinePrefix(text, prefix string) bool {
	for _, line := range strings.Split(text, "\n") {
		if strings.HasPrefix(line, prefix) {
			return true
		}
	}
	return false
}

func parseAddressBarRow(row string) (marker byte, idx string, candidate string, ok bool) {
	trimmed := strings.TrimLeft(row, " ")
	if len(trimmed) == 0 {
		return 0, "", "", false
	}
	switch trimmed[0] {
	case '-', '+', '~':
		marker = trimmed[0]
		trimmed = strings.TrimLeft(trimmed[1:], " ")
	}
	if !strings.HasPrefix(trimmed, "[") {
		return 0, "", "", false
	}
	closeIdx := strings.IndexByte(trimmed, ']')
	if closeIdx <= 1 {
		return 0, "", "", false
	}
	idx = trimmed[1:closeIdx]
	for i := range len(idx) {
		if idx[i] < '0' || idx[i] > '9' {
			return 0, "", "", false
		}
	}
	rest := strings.TrimPrefix(trimmed[closeIdx+1:], "*")
	rest = strings.TrimLeft(rest, " ")
	role, _, _ := strings.Cut(rest, " ")
	if !isBrowserAddressBarRole(role) {
		return 0, "", "", false
	}
	_, afterEq, hasEq := strings.Cut(rest, ` = "`)
	if !hasEq {
		return 0, "", "", false
	}
	quoted, _ := quotedPrefix(`"` + afterEq)
	candidate = normalizeAddressBarCandidate(quoted)
	if candidate == "" {
		return 0, "", "", false
	}
	return marker, idx, candidate, true
}

// extractAgentBrowserAddressBarURL returns the URL shown in the browser
// address bar of a get_window_state / readback reply, along with the chrome
// address-bar index when learned from a full read (or clearIdx=true on a
// reindexed delta). It never inspects web page content: when structured
// elements are present they are authoritative (no markdown fallthrough),
// query-filtered markdown-only reads are skipped, and delta diffs ignore
// removed `- [N]` rows and match only `+`/`~` rows whose index equals
// knownAddrIdx from the latest full read.
func extractAgentBrowserAddressBarURL(result json.RawMessage, queryFiltered bool, knownAddrIdx string) (addrURL, detectedIdx string, clearIdx bool) {
	var parsed struct {
		IsError    bool `json:"isError"`
		Structured struct {
			SinceStatus string `json:"since_status"`
			TreeDiff    string `json:"tree_diff"`
			Tree        string `json:"tree_markdown"`
			Elements    []struct {
				ElementIndex *int   `json:"element_index"`
				Token        string `json:"element_token"`
				Role         string `json:"role"`
				Value        any    `json:"value"`
				InWeb        bool   `json:"in_web_content"`
			} `json:"elements"`
		} `json:"structuredContent"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	if json.Unmarshal(result, &parsed) != nil || parsed.IsError {
		return "", "", false
	}
	var contentTexts []string
	for _, part := range parsed.Content {
		if part.Type == "text" && part.Text != "" {
			contentTexts = append(contentTexts, part.Text)
		}
	}
	combinedText := strings.Join(contentTexts, "\n")
	isNoChange := parsed.Structured.SinceStatus == "no_change" ||
		strings.Contains(combinedText, "since_status=no_change") ||
		hasLinePrefix(combinedText, "no change since ")
	if isNoChange {
		return "", "", false
	}
	isReindexed := parsed.Structured.SinceStatus == "reindexed" ||
		strings.Contains(combinedText, "since_status=reindexed") ||
		hasLinePrefix(parsed.Structured.TreeDiff, "reindexed:") ||
		hasLinePrefix(combinedText, "reindexed:")
	if isReindexed {
		return "", "", true
	}
	isDiff := parsed.Structured.SinceStatus == "diff" ||
		strings.Contains(combinedText, "since_status=diff") ||
		hasLinePrefix(parsed.Structured.TreeDiff, "since s") ||
		hasLinePrefix(combinedText, "since s")
	if len(parsed.Structured.Elements) > 0 {
		for _, el := range parsed.Structured.Elements {
			if el.InWeb || !isBrowserAddressBarRole(el.Role) {
				continue
			}
			if val, ok := el.Value.(string); ok {
				if candidate := normalizeAddressBarCandidate(val); candidate != "" {
					if !queryFiltered && !isDiff {
						idx := elementIndexString(el.ElementIndex, el.Token)
						return candidate, idx, idx == ""
					}
					return candidate, "", !isDiff
				}
			}
		}
		// Structured elements carry authoritative in_web_content metadata;
		// never fall through to flat/query markdown when elements are present.
		// Any non-diff read replaced cua-driver's latest snapshot, so clear
		// stale addrIdx when no chrome address bar was learned.
		return "", "", !isDiff
	}
	if queryFiltered {
		return "", "", !isDiff
	}
	if isDiff {
		if knownAddrIdx == "" {
			return "", "", false
		}
		var diffSources []string
		if parsed.Structured.TreeDiff != "" {
			diffSources = append(diffSources, parsed.Structured.TreeDiff)
		}
		diffSources = append(diffSources, contentTexts...)
		for _, src := range diffSources {
			if u := extractAddressBarFromDiff(src, knownAddrIdx); u != "" {
				return u, knownAddrIdx, false
			}
		}
		return "", "", false
	}
	var trees []string
	if parsed.Structured.Tree != "" {
		trees = append(trees, parsed.Structured.Tree)
	}
	trees = append(trees, contentTexts...)
	for _, tree := range trees {
		if u, idx := extractAddressBarFromTree(tree); u != "" {
			return u, idx, idx == ""
		}
	}
	return "", "", true
}

func extractAddressBarFromDiff(diffText, knownAddrIdx string) string {
	for _, row := range strings.Split(diffText, "\n") {
		marker, idx, candidate, ok := parseAddressBarRow(row)
		if !ok || (marker != '+' && marker != '~') || idx != knownAddrIdx {
			continue
		}
		return candidate
	}
	return ""
}

func extractAddressBarFromTree(tree string) (string, string) {
	rows := strings.Split(tree, "\n")
	indent := func(row string) int { return len(row) - len(strings.TrimLeft(row, " ")) }
	web := -1
	for _, row := range rows {
		if web >= 0 && indent(row) > web {
			continue
		}
		web = -1
		trimmed := strings.TrimLeft(row, " -+~")
		if strings.Contains(row, "] AXWebArea") || strings.HasPrefix(trimmed, "AXWebArea") ||
			strings.Contains(row, "] Document") || strings.HasPrefix(trimmed, "Document") {
			web = indent(row)
			continue
		}
		_, idx, candidate, ok := parseAddressBarRow(row)
		if ok {
			return candidate, idx
		}
	}
	return "", ""
}

// inspectAgentBrowserBotWall inspects an agent_browser window read or
// post-action readback, updates the recorded chrome address-bar index for
// delta tracking, and returns a structured signal + COMPUTER_BOT_WALL hint
// (halting further inputs in this task) when the address bar shows a
// deterministic challenge or risk-control URL.
func (c *cuaSession) inspectAgentBrowserBotWall(pid, window any, result json.RawMessage, queryFiltered bool) (*botWallSignal, string) {
	if c == nil || c.op == nil || len(result) == 0 {
		return nil, ""
	}
	_, _, held, _ := c.agentChromeTabWindow(pid, window)
	addrURL, detectedIdx, clearIdx := extractAgentBrowserAddressBarURL(result, queryFiltered, held.addrIdx)
	if clearIdx {
		c.setAgentChromeAddrIdx(pid, window, "")
	} else if detectedIdx != "" {
		c.setAgentChromeAddrIdx(pid, window, detectedIdx)
	}
	if addrURL == "" {
		return nil, ""
	}
	family := classifyBotWallURL(addrURL)
	if family == "" {
		return nil, ""
	}
	c.op.blockAgentChromeOnBotWall(family, addrURL)
	signal := &botWallSignal{
		Detected:          true,
		Family:            family,
		Channel:           botWallChannelAgentBrowser,
		RecommendedRoute:  domainRouteHumanlike,
		RecommendedAction: "report_blocker",
	}
	kind := "captcha"
	if parsed, err := url.Parse(addrURL); err == nil {
		lowerPath := strings.ToLower(parsed.Path)
		if pathHasPrefixSegment(lowerPath, "/website-login/error") || pathHasPrefixSegment(lowerPath, "/web-login/error") {
			kind = "rate_limited"
		}
	}
	hint := fmt.Sprintf("COMPUTER_BOT_WALL: detected %s challenge or risk-control wall in the Computer's own browser (%s). Further inputs in this task have been halted. Call ui.computer.report_blocker({kind: %q, url: %q}) now, tell the user what the page asks for, and end the task without sending more clicks.", family, addrURL, kind, addrURL)
	return signal, hint
}

// attachBotWallResult merges _meta.bot_wall and its COMPUTER_BOT_WALL hint
// onto result idempotently (skipping if _meta.bot_wall is already attached).
// It also attaches to isError:true replies (e.g. a run_script whose waitFor
// failed after redirecting to a challenge page) when the caller observed a
// bot wall from a separate successful read.
func attachBotWallResult(result json.RawMessage, signal *botWallSignal, hint string) json.RawMessage {
	if signal == nil || len(result) == 0 {
		return result
	}
	var reply map[string]any
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	meta, _ := reply["_meta"].(map[string]any)
	if meta == nil {
		meta = map[string]any{}
	}
	if _, exists := meta["bot_wall"]; exists {
		return result
	}
	meta["bot_wall"] = signal
	reply["_meta"] = meta
	content, _ := reply["content"].([]any)
	reply["content"] = append(content, map[string]any{"type": "text", "text": hint})
	encoded, err := json.Marshal(reply)
	if err != nil {
		return result
	}
	return encoded
}

// annotateAgentBrowserBotWall inspects the browser address bar in an
// agent_browser window read. On a deterministic challenge or risk-control URL,
// it attaches _meta.bot_wall, appends a structured COMPUTER_BOT_WALL notice,
// and immediately halts further inputs in this task so a blind ui_exec loop
// cannot hammer the challenge page.
func (c *cuaSession) annotateAgentBrowserBotWall(pid, window any, result json.RawMessage, queryFiltered bool) json.RawMessage {
	signal, hint := c.inspectAgentBrowserBotWall(pid, window, result, queryFiltered)
	return attachBotWallResult(result, signal, hint)
}
