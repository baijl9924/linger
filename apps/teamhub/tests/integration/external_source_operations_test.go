package integration_test

import (
	"crypto/sha256"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func TestExternalSourceStatusCheckAndReauthorization(t *testing.T) {
	allowParallelIntegrationTest(t)
	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(t.Context(), databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	provider := &fakeGmailProvider{identityEmail: "alice@example.test"}
	composioFake := newFakeComposio(t)
	cfg := config.ForTest(func(c *config.Config) {
		c.DatabaseURL = databaseURL
		c.SessionTTL = time.Hour
		c.CookieName = "teamhub_session"
		c.ArtifactStorageRoot = t.TempDir()
		c.ArtifactMaxBytes = 2 << 20
	})
	composioFake.configure(&cfg)
	application, err := newTestApp(t.Context(), cfg, skipping(app.SkillInstall), skipping(app.SkillPackageProbe),
		withComposio(provider), starting(app.JobQueue))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(application.Close)
	server := httptest.NewServer(application.Handler())
	registerIntegrationServerCleanup(t, server)
	env := &testEnv{t: t, databaseURL: databaseURL, pool: pool, server: server}
	alice := env.login("alice", alicePassword)

	createConnection := func(key string) (connection struct {
		ID       string `json:"id"`
		Status   string `json:"status"`
		Revision int64  `json:"revision"`
	}) {
		status, _, body := env.request(alice, http.MethodPost, "/v0/external-connections", map[string]any{"app_key": "gmail"}, key)
		if status != http.StatusCreated {
			t.Fatalf("create connection status=%d body=%s", status, body)
		}
		decode(t, body, &connection)
		completeAuthorizations(t, env, alice)
		if !waitForExternalSource(func() bool {
			status, _, body = env.request(alice, http.MethodGet, "/v0/external-connections/"+connection.ID, nil, "")
			if status == http.StatusOK {
				decode(t, body, &connection)
			}
			return status == http.StatusOK && connection.Status == "active"
		}) {
			t.Fatalf("connection not active: %s", body)
		}
		return
	}
	upstreamOf := func(connectionID string) string {
		var upstream string
		if err := pool.QueryRow(t.Context(), `SELECT upstream_connection_id FROM external_connections WHERE id=$1`, connectionID).Scan(&upstream); err != nil {
			t.Fatal(err)
		}
		return upstream
	}
	type connectionView struct {
		ID                              string `json:"id"`
		Status                          string `json:"status"`
		Revision                        int64  `json:"revision"`
		StatusCheckRequestedAt          string `json:"status_check_requested_at"`
		Reauthorizing                   bool   `json:"reauthorizing"`
		ReauthorizationConnectURL       string `json:"reauthorization_connect_url"`
		ReauthorizationConnectExpiresAt string `json:"reauthorization_connect_expires_at"`
		ReauthorizationErrorCode        string `json:"reauthorization_error_code"`
	}
	getConnection := func(connectionID string) (connection connectionView, ok bool) {
		status, _, body := env.request(alice, http.MethodGet, "/v0/external-connections/"+connectionID, nil, "")
		if status != http.StatusOK {
			return connection, false
		}
		decode(t, body, &connection)
		return connection, true
	}
	// A requested status check makes the reconcile due; the connection shows the
	// request until the reconcile writes its result.
	requestStatusCheck := func(connectionID string, revision int64, key string) connectionView {
		status, _, body := env.request(alice, http.MethodPost,
			"/v0/external-connections/"+connectionID+"/status-checks",
			map[string]any{"expected_revision": revision}, key)
		if status != http.StatusAccepted {
			t.Fatalf("status check status=%d body=%s", status, body)
		}
		var requested connectionView
		decode(t, body, &requested)
		if requested.ID != connectionID || requested.StatusCheckRequestedAt == "" {
			t.Fatalf("status check response=%s", body)
		}
		var checked connectionView
		if !waitForExternalSource(func() bool {
			var ok bool
			checked, ok = getConnection(connectionID)
			return ok && checked.StatusCheckRequestedAt == ""
		}) {
			t.Fatalf("status check did not finish: %+v", checked)
		}
		return checked
	}
	// A reauthorization lives on the connection until its job settles it.
	requestReauthorization := func(connectionID string, revision int64, key string) {
		status, _, body := env.request(alice, http.MethodPost,
			"/v0/external-connections/"+connectionID+"/reauthorizations",
			map[string]any{"expected_revision": revision}, key)
		if status != http.StatusAccepted {
			t.Fatalf("reauthorization status=%d body=%s", status, body)
		}
		var started connectionView
		decode(t, body, &started)
		if started.ID != connectionID || !started.Reauthorizing || started.ReauthorizationConnectURL == "" || started.ReauthorizationConnectExpiresAt == "" || started.ReauthorizationErrorCode != "" {
			t.Fatalf("reauthorization response=%s", body)
		}
	}

	connection := createConnection("operation-connection")
	originalOperationUpstream := upstreamOf(connection.ID)
	composioFake.setStatus(originalOperationUpstream, composio.ConnectionExpired)
	if checked := requestStatusCheck(connection.ID, connection.Revision, "explicit-status-check"); checked.Status != "expired" || checked.Revision != connection.Revision {
		t.Fatalf("status check did not freeze expired state: %+v", checked)
	}

	requestReauthorization(connection.ID, connection.Revision, "reauthorization")
	completeAuthorizations(t, env, alice)
	var reauthorized connectionView
	if !waitForExternalSource(func() bool {
		var ok bool
		reauthorized, ok = getConnection(connection.ID)
		return ok && !reauthorized.Reauthorizing
	}) {
		t.Fatalf("same-identity reauthorization did not settle: %+v", reauthorized)
	}
	// Success requires a compatible identity; a mismatch would fail it.
	if reauthorized.Status != "active" || reauthorized.Revision != connection.Revision+1 || reauthorized.ReauthorizationErrorCode != "" || reauthorized.ReauthorizationConnectURL != "" || upstreamOf(connection.ID) == originalOperationUpstream {
		t.Fatalf("same-identity reauthorization result=%+v", reauthorized)
	}

	provider.mu.Lock()
	provider.identityEmail = "alice+mismatch@example.test"
	provider.mu.Unlock()
	mismatchConnection := createConnection("mismatch-connection")
	originalUpstream := upstreamOf(mismatchConnection.ID)
	composioFake.setStatus(originalUpstream, composio.ConnectionExpired)
	requestStatusCheck(mismatchConnection.ID, mismatchConnection.Revision, "mismatch-status-check")
	provider.mu.Lock()
	provider.identityEmail = "someone-else@example.test"
	provider.mu.Unlock()
	requestReauthorization(mismatchConnection.ID, mismatchConnection.Revision, "mismatch-reauthorization")
	var candidateUpstream string
	if err := pool.QueryRow(t.Context(), `SELECT reauthorization_upstream_id FROM external_connections WHERE id=$1`, mismatchConnection.ID).Scan(&candidateUpstream); err != nil {
		t.Fatal(err)
	}
	completeAuthorizations(t, env, alice)
	var mismatch connectionView
	if !waitForExternalSource(func() bool {
		var ok bool
		mismatch, ok = getConnection(mismatchConnection.ID)
		return ok && !mismatch.Reauthorizing
	}) {
		t.Fatalf("mismatch reauthorization not settled: %+v", mismatch)
	}
	if currentUpstream := upstreamOf(mismatchConnection.ID); mismatch.ReauthorizationErrorCode != "identity_mismatch" || mismatch.Revision != mismatchConnection.Revision || currentUpstream != originalUpstream {
		t.Fatalf("mismatch result=%+v upstream=%q want=%q", mismatch, currentUpstream, originalUpstream)
	}
	var candidateRevokeRequested bool
	if err := pool.QueryRow(t.Context(), `SELECT revoke_requested_at IS NOT NULL FROM external_connection_upstreams WHERE upstream_id=$1`, candidateUpstream).Scan(&candidateRevokeRequested); err != nil || !candidateRevokeRequested {
		t.Fatalf("rejected candidate %q was not given up: err=%v", candidateUpstream, err)
	}
}

func TestMailConnectionResolvesAccountTenant(t *testing.T) {
	allowParallelIntegrationTest(t)
	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(t.Context(), databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	composioFake := newFakeComposio(t)
	cfg := config.ForTest(func(c *config.Config) {
		c.DatabaseURL = databaseURL
		c.SessionTTL = time.Hour
		c.CookieName = "teamhub_session"
		c.ArtifactStorageRoot = t.TempDir()
		c.ArtifactMaxBytes = 2 << 20
	})
	composioFake.configure(&cfg)
	application, err := newTestApp(t.Context(), cfg, skipping(app.SkillInstall), skipping(app.SkillPackageProbe),
		withComposio(&fakeGmailProvider{identityEmail: "alice@example.test"}))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(application.Close)
	server := httptest.NewServer(application.Handler())
	registerIntegrationServerCleanup(t, server)
	env := &testEnv{t: t, databaseURL: databaseURL, pool: pool, server: server}
	alice := env.login("alice", alicePassword)
	mailJobs := func() (count int, tenants []string) {
		rows, err := pool.Query(t.Context(), `SELECT args->>'tenant_id' FROM river_job WHERE kind='external.mail_connection' ORDER BY id`)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		for rows.Next() {
			var tenant string
			if err := rows.Scan(&tenant); err != nil {
				t.Fatal(err)
			}
			tenants = append(tenants, tenant)
		}
		return len(tenants), tenants
	}
	create := func(appKey, key string) (int, string) {
		status, _, body := env.request(alice, http.MethodPost, "/v0/external-connections", map[string]any{"app_key": appKey}, key)
		var connection struct {
			ID string `json:"id"`
		}
		if status == http.StatusCreated {
			decode(t, body, &connection)
		}
		return status, connection.ID
	}

	status, first := create("gmail", "mail-connect")
	if status != http.StatusCreated {
		t.Fatalf("gmail connect status=%d", status)
	}
	if count, tenants := mailJobs(); count != 1 || tenants[0] != acmeTenant {
		t.Fatalf("mail jobs after connect = %v", tenants)
	}
	// Connect carries no key: a repeat opens a second pending connection with its own import.
	status, second := create("gmail", "mail-connect")
	if status != http.StatusCreated || second == "" || second == first {
		t.Fatalf("second connect status=%d id=%q first %q", status, second, first)
	}
	if count, tenants := mailJobs(); count != 2 || tenants[1] != acmeTenant {
		t.Fatalf("mail jobs after second connect = %v", tenants)
	}
	if status, _ := create("notion", "notion-connect"); status != http.StatusCreated {
		t.Fatalf("notion connect status=%d", status)
	}
	if count, tenants := mailJobs(); count != 2 {
		t.Fatalf("mail jobs after notion connect = %v", tenants)
	}
}

func TestExternalSourceReauthorizationTerminatesOnProviderAuthFailure(t *testing.T) {
	allowParallelIntegrationTest(t)
	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(t.Context(), databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	releaseIdentity := make(chan struct{})
	provider := &fakeGmailProvider{
		identityEmail: "alice@example.test",
		identityErrs: map[string]error{
			"ca_link_2": composio.RemoteStatusError("identify Gmail account", http.StatusForbidden),
		},
		identityWait: map[string]chan struct{}{
			"ca_link_2": releaseIdentity,
		},
	}
	composioFake := newFakeComposio(t)
	cfg := config.ForTest(func(c *config.Config) {
		c.DatabaseURL = databaseURL
		c.SessionTTL = time.Hour
		c.CookieName = "teamhub_session"
		c.ArtifactStorageRoot = t.TempDir()
		c.ArtifactMaxBytes = 2 << 20
	})
	composioFake.configure(&cfg)
	application, err := newTestApp(t.Context(), cfg, skipping(app.SkillInstall), skipping(app.SkillPackageProbe),
		withComposio(provider), starting(app.JobQueue))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(application.Close)
	server := httptest.NewServer(application.Handler())
	registerIntegrationServerCleanup(t, server)
	env := &testEnv{t: t, databaseURL: databaseURL, pool: pool, server: server}
	alice := env.login("alice", alicePassword)

	// Create and activate the canonical Gmail connection (ca_link_1).
	status, _, body := env.request(alice, http.MethodPost, "/v0/external-connections", map[string]any{"app_key": "gmail"}, "reauth-term-connect")
	if status != http.StatusCreated {
		t.Fatalf("create connection status=%d body=%s", status, body)
	}
	var connection struct {
		ID       string `json:"id"`
		Status   string `json:"status"`
		Revision int64  `json:"revision"`
	}
	decode(t, body, &connection)
	completeAuthorizations(t, env, alice)
	if !waitForExternalSource(func() bool {
		status, _, body = env.request(alice, http.MethodGet, "/v0/external-connections/"+connection.ID, nil, "")
		if status == http.StatusOK {
			decode(t, body, &connection)
		}
		return status == http.StatusOK && connection.Status == "active"
	}) {
		t.Fatalf("connection not active: %s", body)
	}
	var originalUpstream string
	if err := pool.QueryRow(t.Context(), `SELECT upstream_connection_id FROM external_connections WHERE id=$1`, connection.ID).Scan(&originalUpstream); err != nil {
		t.Fatal(err)
	}

	// Expire the canonical connection via an explicit status check.
	composioFake.setStatus(originalUpstream, composio.ConnectionExpired)
	status, _, body = env.request(alice, http.MethodPost,
		"/v0/external-connections/"+connection.ID+"/status-checks",
		map[string]any{"expected_revision": connection.Revision}, "reauth-term-status-check")
	if status != http.StatusAccepted {
		t.Fatalf("status check status=%d body=%s", status, body)
	}
	if !waitForExternalSource(func() bool {
		var currentStatus string
		var requested bool
		err := pool.QueryRow(t.Context(), `SELECT status, status_check_requested_at IS NOT NULL FROM external_connections WHERE id=$1`, connection.ID).Scan(&currentStatus, &requested)
		return err == nil && currentStatus == "expired" && !requested
	}) {
		t.Fatal("connection did not transition to expired")
	}

	// Prepare a Room and a connection_auth card waiting on this Gmail connection.
	roomID := createPrivateRoom(t, env, alice, "Reauth terminal failure", "reauth-term-room")
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("member: %d %s", code, body)
	}
	cards := typedcard.New(pool)
	cards.SetConnectionAuthorizer(composioFake.externalSources(t, pool, provider))
	hash := sha256.Sum256([]byte("reauth-term-card"))
	createdCard, err := cards.CreateDecision(t.Context(), roomID, acmeOfficialAgentManagementID, "reauth-term-card", hash[:], typedcard.DecisionCommand{
		DeciderActorID: "actor_acme_alice",
		ConnectionAuth: &typedcard.ConnectionAuthDecision{Prompt: "Reconnect Gmail for the Room Agent", AppKey: "gmail"},
	})
	if err != nil {
		t.Fatal(err)
	}

	// Start reauthorization (creates ca_link_2) and approve the card while ca_link_2 identity is held.
	status, _, body = env.request(alice, http.MethodPost,
		"/v0/external-connections/"+connection.ID+"/reauthorizations",
		map[string]any{"expected_revision": connection.Revision}, "reauth-term-start")
	if status != http.StatusAccepted {
		t.Fatalf("reauthorization status=%d body=%s", status, body)
	}
	var candidateUpstream string
	if err := pool.QueryRow(t.Context(), `SELECT reauthorization_upstream_id FROM external_connections WHERE id=$1`, connection.ID).Scan(&candidateUpstream); err != nil {
		t.Fatal(err)
	}
	if candidateUpstream != "ca_link_2" {
		t.Fatalf("candidateUpstream=%q want ca_link_2", candidateUpstream)
	}

	status, _, body = env.request(alice, http.MethodPost, "/v0/decisions/"+createdCard.DecisionID,
		map[string]any{"expected_version": 1, "decision": "approve", "connection_id": connection.ID}, "reauth-term-approve")
	if status != http.StatusOK {
		t.Fatalf("approve card status=%d body=%s", status, body)
	}
	var cardStatus string
	if err := pool.QueryRow(t.Context(), `SELECT status FROM decisions WHERE id=$1`, createdCard.DecisionID).Scan(&cardStatus); err != nil || cardStatus != "authorizing" {
		t.Fatalf("card status=%q err=%v want authorizing", cardStatus, err)
	}

	// Release IdentifyGmail (returns provider 403) and wake the reauthorization job.
	close(releaseIdentity)
	completeAuthorizations(t, env, alice)

	type connectionView struct {
		Status                   string `json:"status"`
		Revision                 int64  `json:"revision"`
		Reauthorizing            bool   `json:"reauthorizing"`
		ReauthorizationErrorCode string `json:"reauthorization_error_code"`
	}
	var settled connectionView
	if !waitForExternalSource(func() bool {
		status, _, body := env.request(alice, http.MethodGet, "/v0/external-connections/"+connection.ID, nil, "")
		if status != http.StatusOK {
			return false
		}
		var current connectionView
		decode(t, body, &current)
		settled = current
		return !settled.Reauthorizing
	}) {
		t.Fatalf("reauthorization did not settle: %+v", settled)
	}
	if settled.Status != "expired" || settled.Revision != connection.Revision || settled.ReauthorizationErrorCode != "provider_auth_failed" {
		t.Fatalf("settled=%+v want expired, revision %d, provider_auth_failed", settled, connection.Revision)
	}
	var currentUpstream string
	if err := pool.QueryRow(t.Context(), `SELECT upstream_connection_id FROM external_connections WHERE id=$1`, connection.ID).Scan(&currentUpstream); err != nil || currentUpstream != originalUpstream {
		t.Fatalf("currentUpstream=%q want %q err=%v", currentUpstream, originalUpstream, err)
	}
	var candidateRevokeRequested bool
	if err := pool.QueryRow(t.Context(), `SELECT revoke_requested_at IS NOT NULL FROM external_connection_upstreams WHERE upstream_id=$1`, candidateUpstream).Scan(&candidateRevokeRequested); err != nil || !candidateRevokeRequested {
		t.Fatalf("candidate %q revoke_requested=%t err=%v", candidateUpstream, candidateRevokeRequested, err)
	}
	var jobState string
	var jobAttempt int
	if !waitForExternalSource(func() bool {
		err := pool.QueryRow(t.Context(), `SELECT state::text, attempt FROM river_job WHERE kind='external.reauthorization' AND args->>'connection_id'=$1 ORDER BY id DESC LIMIT 1`, connection.ID).Scan(&jobState, &jobAttempt)
		return err == nil && jobState == "completed"
	}) {
		t.Fatalf("reauthorization job state=%q attempt=%d want completed on attempt 1", jobState, jobAttempt)
	}
	if jobAttempt != 1 {
		t.Fatalf("reauthorization job attempt=%d want 1 (must not retry terminal provider auth failure)", jobAttempt)
	}
	if !waitForExternalSource(func() bool {
		err := pool.QueryRow(t.Context(), `SELECT status FROM decisions WHERE id=$1`, createdCard.DecisionID).Scan(&cardStatus)
		return err == nil && cardStatus == "failed"
	}) {
		t.Fatalf("waiting connection_auth card status=%q want failed", cardStatus)
	}
}

func TestMailConnectionReauthorizationAndDuplicateRecoveryResumeSync(t *testing.T) {
	allowParallelIntegrationTest(t)
	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(t.Context(), databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	provider := &fakeGmailProvider{identityEmail: "alice@example.test"}
	composioFake := newFakeComposio(t)
	cfg := config.ForTest(func(c *config.Config) {
		c.DatabaseURL = databaseURL
		c.SessionTTL = time.Hour
		c.CookieName = "teamhub_session"
		c.ArtifactStorageRoot = t.TempDir()
		c.ArtifactMaxBytes = 2 << 20
	})
	composioFake.configure(&cfg)
	application, err := newTestApp(t.Context(), cfg, skipping(app.SkillInstall), skipping(app.SkillPackageProbe),
		withComposio(provider), starting(app.JobQueue))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(application.Close)
	server := httptest.NewServer(application.Handler())
	registerIntegrationServerCleanup(t, server)
	env := &testEnv{t: t, databaseURL: databaseURL, pool: pool, server: server}
	alice := env.login("alice", alicePassword)

	waitMailImportRevision := func(connectionID string, wantRevision int64) {
		t.Helper()
		if !waitForExternalSource(func() bool {
			var ready bool
			err := pool.QueryRow(t.Context(), `SELECT status='active' AND revision=$2 AND mail_import_status='completed' AND mail_import_revision=$2 AND mail_synced_until IS NOT NULL FROM external_connections WHERE id=$1`, connectionID, wantRevision).Scan(&ready)
			return err == nil && ready
		}) {
			var status, importStatus string
			var rev, importRev int64
			_ = pool.QueryRow(t.Context(), `SELECT status,revision,coalesce(mail_import_status,''),coalesce(mail_import_revision,0) FROM external_connections WHERE id=$1`, connectionID).Scan(&status, &rev, &importStatus, &importRev)
			t.Fatalf("mail import did not catch up to revision %d: status=%s revision=%d mail_import_status=%s mail_import_revision=%d", wantRevision, status, rev, importStatus, importRev)
		}
	}
	expireConnection := func(connectionID string, expectedRevision int64, key string) {
		t.Helper()
		var upstream string
		if err := pool.QueryRow(t.Context(), `SELECT upstream_connection_id FROM external_connections WHERE id=$1`, connectionID).Scan(&upstream); err != nil {
			t.Fatal(err)
		}
		composioFake.setStatus(upstream, composio.ConnectionExpired)
		status, _, body := env.request(alice, http.MethodPost,
			"/v0/external-connections/"+connectionID+"/status-checks",
			map[string]any{"expected_revision": expectedRevision}, key)
		if status != http.StatusAccepted {
			t.Fatalf("status check status=%d body=%s", status, body)
		}
		if !waitForExternalSource(func() bool {
			var current string
			err := pool.QueryRow(t.Context(), `SELECT status FROM external_connections WHERE id=$1`, connectionID).Scan(&current)
			return err == nil && current == "expired"
		}) {
			t.Fatalf("connection %s did not expire", connectionID)
		}
	}

	// Connect Gmail and confirm initial mail import completes at revision 1.
	status, _, body := env.request(alice, http.MethodPost, "/v0/external-connections", map[string]any{"app_key": "gmail"}, "mail-reauth-connect")
	if status != http.StatusCreated {
		t.Fatalf("create connection status=%d body=%s", status, body)
	}
	var connection struct {
		ID       string `json:"id"`
		Revision int64  `json:"revision"`
	}
	decode(t, body, &connection)
	completeAuthorizations(t, env, alice)
	waitMailImportRevision(connection.ID, 1)

	// Reauthorizing an expired Gmail connection advances revision to 2 and must
	// enqueue mail import so mail_import_revision catches up and nightly sync resumes.
	expireConnection(connection.ID, 1, "mail-reauth-expire-1")
	status, _, body = env.request(alice, http.MethodPost,
		"/v0/external-connections/"+connection.ID+"/reauthorizations",
		map[string]any{"expected_revision": 1}, "mail-reauth-start")
	if status != http.StatusAccepted {
		t.Fatalf("reauthorization status=%d body=%s", status, body)
	}
	completeAuthorizations(t, env, alice)
	waitMailImportRevision(connection.ID, 2)

	// Verify nightly sync queues the reauthorized connection at revision 2.
	if _, err := pool.Exec(t.Context(), `UPDATE external_connections SET mail_synced_until=now()-interval '2 days' WHERE id=$1`, connection.ID); err != nil {
		t.Fatal(err)
	}
	if err := externalsource.New(pool, provider).EnqueueMailSyncs(t.Context(), time.Now().Add(24*time.Hour)); err != nil {
		t.Fatal(err)
	}
	if got := countRows(t, env, `SELECT count(*) FROM river_job WHERE kind='external.mail_sync' AND args->>'connection_id'=$1 AND (args->>'revision')::bigint=2`, connection.ID); got != 1 {
		t.Fatalf("nightly mail sync jobs for reauthorized revision 2 = %d, want 1", got)
	}

	// Reconnecting the same expired mailbox via a new Connect flow recovers the
	// canonical connection at revision 3 and must also catch up mail_import_revision.
	expireConnection(connection.ID, 2, "mail-reauth-expire-2")
	status, _, body = env.request(alice, http.MethodPost, "/v0/external-connections", map[string]any{"app_key": "gmail"}, "mail-reauth-duplicate-recovery")
	if status != http.StatusCreated {
		t.Fatalf("duplicate recovery connect status=%d body=%s", status, body)
	}
	completeAuthorizations(t, env, alice)
	waitMailImportRevision(connection.ID, 3)
}
