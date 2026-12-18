package integration_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentsendmessage"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type uploadedDocumentAsset struct {
	ID              string
	ContentObjectID string
}

type blockingDeleteObjectStore struct {
	artifactstore.ObjectStore
	started chan struct{}
	release chan struct{}
	deletes atomic.Int32
}

func (store *blockingDeleteObjectStore) Delete(ctx context.Context, key string) error {
	store.deletes.Add(1)
	if store.started != nil {
		close(store.started)
	}
	if store.release != nil {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-store.release:
		}
	}
	return store.ObjectStore.Delete(ctx, key)
}

type countingDeleteObjectStore struct {
	artifactstore.ObjectStore
	headStarted chan struct{}
	headRelease chan struct{}
	deletes     atomic.Int32
}

func (store *countingDeleteObjectStore) Head(ctx context.Context, key string) (artifactstore.Object, error) {
	if store.headStarted != nil {
		close(store.headStarted)
	}
	if store.headRelease != nil {
		select {
		case <-ctx.Done():
			return artifactstore.Object{}, ctx.Err()
		case <-store.headRelease:
		}
	}
	return store.ObjectStore.Head(ctx, key)
}

func (store *countingDeleteObjectStore) Delete(ctx context.Context, key string) error {
	store.deletes.Add(1)
	return store.ObjectStore.Delete(ctx, key)
}

type blockingNotExistHeadObjectStore struct {
	artifactstore.ObjectStore
	headStarted chan struct{}
	headRelease chan struct{}
	deletes     atomic.Int32
}

func (store *blockingNotExistHeadObjectStore) Head(ctx context.Context, _ string) (artifactstore.Object, error) {
	if store.headStarted != nil {
		close(store.headStarted)
	}
	if store.headRelease != nil {
		select {
		case <-ctx.Done():
			return artifactstore.Object{}, ctx.Err()
		case <-store.headRelease:
		}
	}
	return artifactstore.Object{}, os.ErrNotExist
}

func (store *blockingNotExistHeadObjectStore) Delete(ctx context.Context, key string) error {
	store.deletes.Add(1)
	return store.ObjectStore.Delete(ctx, key)
}

type failingHeadObjectStore struct {
	artifactstore.ObjectStore
	headErr error
}

func (store *failingHeadObjectStore) Head(_ context.Context, _ string) (artifactstore.Object, error) {
	return artifactstore.Object{}, store.headErr
}

type cancelingHeadObjectStore struct {
	artifactstore.ObjectStore
	cancel context.CancelFunc
}

func (store *cancelingHeadObjectStore) Head(_ context.Context, _ string) (artifactstore.Object, error) {
	store.cancel()
	return artifactstore.Object{}, context.Canceled
}

type selectiveFailHeadObjectStore struct {
	artifactstore.ObjectStore
	mu          sync.Mutex
	failKeys    map[string]error
	deletedKeys map[string]bool
}

func (store *selectiveFailHeadObjectStore) Head(ctx context.Context, key string) (artifactstore.Object, error) {
	store.mu.Lock()
	err := store.failKeys[key]
	store.mu.Unlock()
	if err != nil {
		return artifactstore.Object{}, err
	}
	return store.ObjectStore.Head(ctx, key)
}

func (store *selectiveFailHeadObjectStore) Delete(ctx context.Context, key string) error {
	store.mu.Lock()
	if store.deletedKeys == nil {
		store.deletedKeys = map[string]bool{}
	}
	store.deletedKeys[key] = true
	store.mu.Unlock()
	return store.ObjectStore.Delete(ctx, key)
}

type selectiveBlockHeadObjectStore struct {
	artifactstore.ObjectStore
	blockKey string
	once     sync.Once
	started  chan struct{}
	release  chan struct{}
}

func (store *selectiveBlockHeadObjectStore) Head(ctx context.Context, key string) (artifactstore.Object, error) {
	if key == store.blockKey {
		store.once.Do(func() {
			if store.started != nil {
				close(store.started)
			}
		})
		if store.release != nil {
			select {
			case <-ctx.Done():
				return artifactstore.Object{}, ctx.Err()
			case <-store.release:
			}
		}
	}
	return store.ObjectStore.Head(ctx, key)
}

func waitForWaitingQueryInCurrentDB(t *testing.T, ctx context.Context, pool *pgxpool.Pool, queryFragment string) {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for {
		var waiting int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity
			WHERE datname=current_database()
			  AND pid <> pg_backend_pid()
			  AND wait_event_type='Lock'
			  AND query LIKE $1`, "%"+queryFragment+"%").Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting > 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for query %q to block on PostgreSQL lock", queryFragment)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func uploadAvailableDocumentAsset(
	t *testing.T,
	ctx context.Context,
	pool *pgxpool.Pool,
	service *document.Service,
	documentID, filename, key string,
	contents []byte,
) uploadedDocumentAsset {
	t.Helper()
	digest := sha256.Sum256(contents)
	planned, err := service.PlanAsset(ctx, document.PlanAssetInput{
		AccountID: "account_document_a", DocumentID: documentID,
		Filename: filename, MediaType: "application/octet-stream",
		SHA256: hex.EncodeToString(digest[:]), SizeBytes: int64(len(contents)),
		IdempotencyKey: key,
	})
	if err != nil {
		t.Fatalf("plan asset %s: %v", key, err)
	}
	if _, err := service.UploadAsset(ctx, document.UploadAssetInput{
		AccountID: "account_document_a", AssetID: planned.Asset.ID,
		Contents: bytes.NewReader(contents),
	}); err != nil {
		t.Fatalf("upload asset %s: %v", key, err)
	}
	var objectID string
	if err := pool.QueryRow(ctx, `SELECT content_object_id FROM document_assets WHERE id=$1`, planned.Asset.ID).Scan(&objectID); err != nil {
		t.Fatalf("read asset object id %s: %v", planned.Asset.ID, err)
	}
	return uploadedDocumentAsset{ID: planned.Asset.ID, ContentObjectID: objectID}
}

func saveBodyAssetRefs(t *testing.T, ctx context.Context, pool *pgxpool.Pool, documentID string, baseSeq int64, assetIDs []string, state []byte) {
	t.Helper()
	if _, saved, err := saveDocumentBody(ctx, pool, documentBodySave{
		DocumentID: documentID, BaseSeq: baseSeq,
		State: state, StateVector: []byte{byte(baseSeq + 1)},
		AssetIDs: assetIDs, EditorIDs: []string{"actor_human_a"},
	}); err != nil || !saved {
		t.Fatalf("save body seq=%d assetIDs=%v saved=%t err=%v", baseSeq, assetIDs, saved, err)
	}
}

func ageDocumentAsset(t *testing.T, ctx context.Context, pool *pgxpool.Pool, assetID string) {
	t.Helper()
	if _, err := pool.Exec(ctx, `UPDATE document_assets
		SET available_at=clock_timestamp()-interval '48 hours' WHERE id=$1`, assetID); err != nil {
		t.Fatal(err)
	}
}

func queryDocumentAssetStatus(t *testing.T, ctx context.Context, pool *pgxpool.Pool, assetID string) string {
	t.Helper()
	var status string
	if err := pool.QueryRow(ctx, `SELECT status FROM document_assets WHERE id=$1`, assetID).Scan(&status); err != nil {
		t.Fatal(err)
	}
	return status
}

func waitSignal(t *testing.T, ch <-chan struct{}, label string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(30 * time.Second):
		t.Fatalf("timed out waiting for %s", label)
	}
}

func TestDocumentAssetCollectorPreservesRetainedRevisionsAndCollectsReleasedOnes(t *testing.T) {
	allowParallelIntegrationTest(t)

	t.Run("history_checkpoint_protects_removed_asset", func(t *testing.T) {
		ctx := t.Context()
		_, pool, objects := newUnifiedDocumentSemanticMutationFixture(t)
		var restoredAssetID string
		runtimeCalls := 0
		service := document.NewWithRuntime(pool, documentRuntimeStub{apply: applyToBody(pool, func(
			input document.ApplyRequest, _ []byte,
		) ([]byte, []byte, []string, []string, string, error) {
			runtimeCalls++
			return input.Restore.TargetStateBytes, []byte{9}, []string{restoredAssetID}, nil, "", nil
		})}, objects)
		service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		asset := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", "diagram.png", "hist-asset-1", []byte("history-asset-bytes"))
		restoredAssetID = asset.ID
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 1, []string{asset.ID}, []byte{11, 12, 13})
		checkpoint, err := service.CreateHistoryCheckpoint(ctx, document.CreateHistoryCheckpointInput{
			AccountID: "account_document_a", DocumentID: "document_human_a",
		})
		if err != nil {
			t.Fatalf("create checkpoint: %v", err)
		}
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 2, []string{}, []byte{14, 15, 16})
		ageDocumentAsset(t, ctx, pool, asset.ID)

		collector := document.NewAssetCollector(service, document.AssetCollectorOptions{
			UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond,
		})
		worked, err := collector.RunOne(ctx)
		if err != nil || worked {
			t.Fatalf("collector deleted History-referenced asset: worked=%t err=%v status=%s",
				worked, err, queryDocumentAssetStatus(t, ctx, pool, asset.ID))
		}
		if status := queryDocumentAssetStatus(t, ctx, pool, asset.ID); status != "available" {
			t.Fatalf("asset status=%q, want available", status)
		}
		if _, err := objects.Head(ctx, asset.ContentObjectID); err != nil {
			t.Fatalf("asset object missing after sweep: %v", err)
		}
		content, err := service.GetHistoryContent(ctx, "account_document_a", checkpoint.ID)
		if err != nil || len(content.AssetManifest) != 1 || content.AssetManifest[0].AssetID != asset.ID {
			t.Fatalf("GetHistoryContent=%+v err=%v", content.AssetManifest, err)
		}
		restored, err := service.RestoreHistoryEntry(ctx, document.RestoreHistoryEntryInput{
			AccountID: "account_document_a", DocumentID: "document_human_a",
			HistoryEntryID: checkpoint.ID,
		})
		if err != nil || restored.Status != document.HistoryRestoreRestored || runtimeCalls != 1 {
			t.Fatalf("RestoreHistoryEntry=%+v calls=%d err=%v", restored, runtimeCalls, err)
		}
		var liveAssets []string
		if err := pool.QueryRow(ctx, `SELECT asset_ids FROM document_bodies WHERE document_id='document_human_a'`).Scan(&liveAssets); err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(liveAssets, []string{asset.ID}) {
			t.Fatalf("restored live body asset_ids=%v, want [%s]", liveAssets, asset.ID)
		}
		restoredContent, err := service.GetHistoryContent(ctx, "account_document_a", restored.HistoryEntry.ID)
		if err != nil || len(restoredContent.AssetManifest) != 1 || restoredContent.AssetManifest[0].AssetID != asset.ID {
			t.Fatalf("restored History entry manifest=%+v err=%v", restoredContent.AssetManifest, err)
		}
	})

	t.Run("pinned_non_history_revision_protects_until_retention_releases_it", func(t *testing.T) {
		ctx := t.Context()
		_, pool, objects := newUnifiedDocumentSemanticMutationFixture(t)
		service := document.NewWithObjectStore(pool, objects)
		service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		asset := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", "pinned.bin", "pinned-asset-1", []byte("pinned-revision-bytes"))
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 1, []string{asset.ID}, []byte{21, 22})
		var pinnedRevisionID string
		if err := pool.QueryRow(ctx, `SELECT snapshot_document_body('document_human_a')`).Scan(&pinnedRevisionID); err != nil {
			t.Fatalf("snapshot_document_body: %v", err)
		}
		if _, err := pool.Exec(ctx, `
			INSERT INTO document_latest_projections(
				tenant_id,document_id,revision_id,persisted_seq,full_state_fingerprint,representation_format,
				filename,media_type,content_object_id,size_bytes,sha256,input_schema_version
			) SELECT tenant_id,document_id,id,persisted_seq,full_state_fingerprint,'markdown',
				'pinned.md','text/markdown','object_pinned_asset_test',1,repeat('a',64),1
			FROM document_revisions WHERE id=$1`, pinnedRevisionID); err != nil {
			t.Fatal(err)
		}
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 2, []string{}, []byte{23, 24})
		if _, err := service.CreateHistoryCheckpoint(ctx, document.CreateHistoryCheckpointInput{
			AccountID: "account_document_a", DocumentID: "document_human_a",
		}); err != nil {
			t.Fatal(err)
		}
		ageDocumentAsset(t, ctx, pool, asset.ID)

		retention := document.NewRetentionCollector(pool)
		drainDocumentRetention(t, retention)
		collector := document.NewAssetCollector(service, document.AssetCollectorOptions{
			UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond,
		})
		if worked, err := collector.RunOne(ctx); err != nil || worked {
			t.Fatalf("collector deleted pinned non-History revision asset: worked=%t err=%v", worked, err)
		}

		if _, err := pool.Exec(ctx, `DELETE FROM document_latest_projections WHERE revision_id=$1`, pinnedRevisionID); err != nil {
			t.Fatal(err)
		}
		drainDocumentRetention(t, retention)
		if worked, err := collector.RunOne(ctx); err != nil || !worked {
			t.Fatalf("collector did not collect released asset: worked=%t err=%v", worked, err)
		}
		if status := queryDocumentAssetStatus(t, ctx, pool, asset.ID); status != "deleted" {
			t.Fatalf("released asset status=%q, want deleted", status)
		}
		if _, err := objects.Head(ctx, asset.ContentObjectID); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("released asset object still exists: %v", err)
		}
	})

	t.Run("stale_deleting_referenced_asset_recovers_without_deleting_object", func(t *testing.T) {
		ctx := t.Context()
		_, pool, objects := newUnifiedDocumentSemanticMutationFixture(t)
		service := document.NewWithObjectStore(pool, objects)
		service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		asset := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", "recover.bin", "recover-asset-1", []byte("recover-bytes"))
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 1, []string{asset.ID}, []byte{31, 32})
		checkpoint, err := service.CreateHistoryCheckpoint(ctx, document.CreateHistoryCheckpointInput{
			AccountID: "account_document_a", DocumentID: "document_human_a",
		})
		if err != nil {
			t.Fatal(err)
		}
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 2, []string{}, []byte{33, 34})
		// Simulate a referenced asset in gc_pending (either reconciled from
		// pre-migration 'deleting' by migration 00931 or left by an ambiguous
		// delete failure) and verify collector recovery.
		if _, err := pool.Exec(ctx, `UPDATE document_assets
			SET available_at=clock_timestamp()-interval '48 hours',
			    status='gc_pending',deleting_at=clock_timestamp()-interval '1 hour',
			    deletion_result='pending',updated_at=clock_timestamp()-interval '1 hour'
			WHERE id=$1`, asset.ID); err != nil {
			t.Fatal(err)
		}

		collector := document.NewAssetCollector(service, document.AssetCollectorOptions{
			UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond,
		})
		if worked, err := collector.RunOne(ctx); err != nil || !worked {
			t.Fatalf("recovery sweep worked=%t err=%v, want true/nil", worked, err)
		}
		if status := queryDocumentAssetStatus(t, ctx, pool, asset.ID); status != "available" {
			t.Fatalf("recovered asset status=%q, want available", status)
		}
		if _, err := objects.Head(ctx, asset.ContentObjectID); err != nil {
			t.Fatalf("recovered asset object was deleted: %v", err)
		}
		if worked, err := collector.RunOne(ctx); err != nil || worked {
			t.Fatalf("second sweep re-claimed recovered asset: worked=%t err=%v", worked, err)
		}
		if _, err := service.GetHistoryContent(ctx, "account_document_a", checkpoint.ID); err != nil {
			t.Fatalf("GetHistoryContent after recovery: %v", err)
		}
	})

	t.Run("stale_deleting_referenced_asset_with_absent_object_marks_deleted", func(t *testing.T) {
		ctx := t.Context()
		_, pool, objects := newUnifiedDocumentSemanticMutationFixture(t)
		service := document.NewWithObjectStore(pool, objects)
		service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		asset := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", "gone.bin", "gone-asset-1", []byte("gone-bytes"))
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 1, []string{asset.ID}, []byte{35, 36})
		if _, err := service.CreateHistoryCheckpoint(ctx, document.CreateHistoryCheckpointInput{
			AccountID: "account_document_a", DocumentID: "document_human_a",
		}); err != nil {
			t.Fatal(err)
		}
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 2, []string{}, []byte{37, 38})
		if err := objects.Delete(ctx, asset.ContentObjectID); err != nil {
			t.Fatal(err)
		}
		// Simulate a referenced asset in gc_pending (either reconciled from
		// pre-migration 'deleting' by migration 00931 or left by an ambiguous
		// delete failure) and verify collector recovery.
		if _, err := pool.Exec(ctx, `UPDATE document_assets
			SET available_at=clock_timestamp()-interval '48 hours',
			    status='gc_pending',deleting_at=clock_timestamp()-interval '1 hour',
			    deletion_result='pending',updated_at=clock_timestamp()-interval '1 hour'
			WHERE id=$1`, asset.ID); err != nil {
			t.Fatal(err)
		}

		collector := document.NewAssetCollector(service, document.AssetCollectorOptions{
			UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond,
		})
		if worked, err := collector.RunOne(ctx); err != nil || !worked {
			t.Fatalf("absent-object recovery worked=%t err=%v", worked, err)
		}
		if status := queryDocumentAssetStatus(t, ctx, pool, asset.ID); status != "deleted" {
			t.Fatalf("absent-object asset status=%q, want deleted", status)
		}
	})

	t.Run("ambiguous_delete_marks_gc_pending_instead_of_available", func(t *testing.T) {
		ctx := t.Context()
		_, pool, rawObjects := newUnifiedDocumentSemanticMutationFixture(t)
		objects := &unknownDeleteObjectStore{ObjectStore: rawObjects, loseResult: true}
		service := document.NewWithObjectStore(pool, objects)
		service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		asset := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", "ambig.bin", "ambig-asset-1", []byte("ambig-bytes"))
		ageDocumentAsset(t, ctx, pool, asset.ID)

		collector := document.NewAssetCollector(service, document.AssetCollectorOptions{
			UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond,
		})
		if worked, err := collector.RunOne(ctx); !worked || err == nil {
			t.Fatalf("ambiguous delete worked=%t err=%v, want true/error", worked, err)
		}
		if status := queryDocumentAssetStatus(t, ctx, pool, asset.ID); status != "gc_pending" {
			t.Fatalf("ambiguous delete status=%q, want gc_pending", status)
		}
		if _, err := service.OpenAssetContent(ctx, "account_document_a", asset.ID); !errors.Is(err, document.ErrAssetUnavailable) {
			t.Fatalf("OpenAssetContent on gc_pending err=%v, want ErrAssetUnavailable", err)
		}
		if _, err := service.OpenAgentAssetContent(ctx, "tenant_document_a", "agent_document_a", "document_human_a", asset.ID); !errors.Is(err, document.ErrAssetUnavailable) {
			t.Fatalf("OpenAgentAssetContent on gc_pending err=%v, want ErrAssetUnavailable", err)
		}
		if worked, err := collector.RunOne(ctx); !worked || err != nil {
			t.Fatalf("gc_pending follow-up sweep worked=%t err=%v", worked, err)
		}
		if status := queryDocumentAssetStatus(t, ctx, pool, asset.ID); status != "deleted" {
			t.Fatalf("reconciled gc_pending status=%q, want deleted", status)
		}
	})

	t.Run("paginates_past_more_than_32_locked_candidates", func(t *testing.T) {
		ctx := t.Context()
		_, pool, objects := newUnifiedDocumentSemanticMutationFixture(t)
		service := document.NewWithObjectStore(pool, objects)
		service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1, MaxDocumentObjects: 64})

		const totalAssets = 35
		for i := range totalAssets {
			asset := uploadAvailableDocumentAsset(
				t, ctx, pool, service, "document_human_a",
				fmt.Sprintf("page-%02d.bin", i), fmt.Sprintf("page-asset-%02d", i),
				[]byte(fmt.Sprintf("page-bytes-%02d", i)),
			)
			ageDocumentAsset(t, ctx, pool, asset.ID)
		}

		// Lock the first 33 ordered candidates so the first 32-row batch has no claimable row.
		rows, err := pool.Query(ctx, `SELECT id FROM document_assets
			WHERE document_id='document_human_a' ORDER BY created_at,id`)
		if err != nil {
			t.Fatal(err)
		}
		var orderedIDs []string
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				t.Fatal(err)
			}
			orderedIDs = append(orderedIDs, id)
		}
		rows.Close()
		if len(orderedIDs) != totalAssets {
			t.Fatalf("ordered asset count=%d, want %d", len(orderedIDs), totalAssets)
		}

		lockTx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = lockTx.Rollback(ctx) }()
		if _, err := lockTx.Exec(ctx, `SELECT id FROM document_assets WHERE id=ANY($1::text[]) FOR UPDATE`, orderedIDs[:33]); err != nil {
			t.Fatal(err)
		}

		collector := document.NewAssetCollector(service, document.AssetCollectorOptions{
			UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond,
		})
		if worked, err := collector.RunOne(ctx); err != nil || !worked {
			t.Fatalf("paginated sweep worked=%t err=%v, want true/nil", worked, err)
		}
		if status := queryDocumentAssetStatus(t, ctx, pool, orderedIDs[33]); status != "deleted" {
			t.Fatalf("34th candidate status=%q, want deleted", status)
		}
	})

	t.Run("stale_worker_defers_to_active_deleting_successor_without_deleting", func(t *testing.T) {
		ctx := t.Context()
		_, pool, rawObjects := newUnifiedDocumentSemanticMutationFixture(t)
		staleStore := &countingDeleteObjectStore{
			ObjectStore: rawObjects,
			headStarted: make(chan struct{}),
			headRelease: make(chan struct{}),
		}
		successorStore := &countingDeleteObjectStore{
			ObjectStore: rawObjects,
			headStarted: make(chan struct{}),
			headRelease: make(chan struct{}),
		}
		staleService := document.NewWithObjectStore(pool, staleStore)
		staleService.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})
		asset := uploadAvailableDocumentAsset(t, ctx, pool, staleService, "document_human_a", "stale-owner.bin", "stale-owner-1", []byte("stale-owner-bytes"))
		ageDocumentAsset(t, ctx, pool, asset.ID)

		staleCollector := document.NewAssetCollector(staleService, document.AssetCollectorOptions{
			UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond,
		})
		staleErrCh := make(chan error, 1)
		go func() {
			_, err := staleCollector.RunOne(ctx)
			staleErrCh <- err
		}()
		waitSignal(t, staleStore.headStarted, "stale worker Head")

		// Age the stale claim so a successor takes ownership while staying in deleting.
		if _, err := pool.Exec(ctx, `UPDATE document_assets
			SET updated_at=clock_timestamp()-interval '1 hour'
			WHERE id=$1 AND status='deleting'`, asset.ID); err != nil {
			t.Fatal(err)
		}
		successorCollector := document.NewAssetCollector(
			document.NewWithObjectStore(pool, successorStore),
			document.AssetCollectorOptions{UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond},
		)
		successorErrCh := make(chan error, 1)
		go func() {
			_, err := successorCollector.RunOne(ctx)
			successorErrCh <- err
		}()
		waitSignal(t, successorStore.headStarted, "successor worker Head")

		close(staleStore.headRelease)
		select {
		case err := <-staleErrCh:
			if !errors.Is(err, document.ErrAssetUnavailable) {
				t.Fatalf("stale worker err=%v, want ErrAssetUnavailable", err)
			}
		case <-time.After(30 * time.Second):
			t.Fatal("timed out waiting for stale worker")
		}
		if got := staleStore.deletes.Load(); got != 0 {
			t.Fatalf("stale worker called Delete %d times while successor held deleting claim", got)
		}

		close(successorStore.headRelease)
		select {
		case err := <-successorErrCh:
			if err != nil {
				t.Fatalf("successor worker err=%v", err)
			}
		case <-time.After(30 * time.Second):
			t.Fatal("timed out waiting for successor worker")
		}
		if status := queryDocumentAssetStatus(t, ctx, pool, asset.ID); status != "deleted" {
			t.Fatalf("asset status=%q, want deleted", status)
		}
	})

	t.Run("stale_negative_head_skips_delete_after_successor_reclaims", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		_, pool, rawObjects := newUnifiedDocumentSemanticMutationFixture(t)
		staleStore := &blockingNotExistHeadObjectStore{
			ObjectStore: rawObjects,
			headStarted: make(chan struct{}),
			headRelease: make(chan struct{}),
		}
		setupService := document.NewWithObjectStore(pool, rawObjects)
		setupService.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})
		asset := uploadAvailableDocumentAsset(t, ctx, pool, setupService, "document_human_a", "stale-neg.bin", "stale-neg-1", []byte("stale-neg-bytes"))
		ageDocumentAsset(t, ctx, pool, asset.ID)

		staleCollector := document.NewAssetCollector(
			document.NewWithObjectStore(pool, staleStore),
			document.AssetCollectorOptions{UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond},
		)
		staleErrCh := make(chan error, 1)
		go func() {
			_, err := staleCollector.RunOne(ctx)
			staleErrCh <- err
		}()
		waitSignal(t, staleStore.headStarted, "stale worker negative Head")

		// Age the stale claim so a successor takes ownership, and verify the
		// delayed negative Head worker reconfirms ownership BEFORE calling
		// Delete (0 deletes, ErrAssetUnavailable).
		if _, err := pool.Exec(ctx, `UPDATE document_assets
			SET updated_at=clock_timestamp()-interval '1 hour'
			WHERE id=$1 AND status='deleting'`, asset.ID); err != nil {
			t.Fatal(err)
		}
		successorStore := &countingDeleteObjectStore{
			ObjectStore: rawObjects,
			headStarted: make(chan struct{}),
			headRelease: make(chan struct{}),
		}
		successorCollector := document.NewAssetCollector(
			document.NewWithObjectStore(pool, successorStore),
			document.AssetCollectorOptions{UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond},
		)
		successorErrCh := make(chan error, 1)
		go func() {
			_, err := successorCollector.RunOne(ctx)
			successorErrCh <- err
		}()
		waitSignal(t, successorStore.headStarted, "successor worker Head")

		close(staleStore.headRelease)
		select {
		case err := <-staleErrCh:
			if !errors.Is(err, document.ErrAssetUnavailable) {
				t.Fatalf("stale negative Head worker err=%v, want ErrAssetUnavailable", err)
			}
		case <-time.After(20 * time.Second):
			t.Fatal("timed out waiting for stale negative Head worker")
		}
		if got := staleStore.deletes.Load(); got != 0 {
			t.Fatalf("stale negative Head worker called Delete %d times after losing claim", got)
		}
		close(successorStore.headRelease)
		select {
		case err := <-successorErrCh:
			if err != nil {
				t.Fatalf("successor worker err=%v", err)
			}
		case <-time.After(20 * time.Second):
			t.Fatal("timed out waiting for successor worker")
		}
	})
}

func TestDocumentAssetCollectorSerializesAgainstConcurrentReferenceCreation(t *testing.T) {
	allowParallelIntegrationTest(t)

	t.Run("uncommitted_snapshot_blocks_gc_and_committed_snapshot_preserves_asset", func(t *testing.T) {
		ctx := t.Context()
		_, pool, objects := newUnifiedDocumentSemanticMutationFixture(t)
		service := document.NewWithObjectStore(pool, objects)
		service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		asset := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", "snap-race.bin", "snap-race-1", []byte("snap-race-bytes"))
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 1, []string{asset.ID}, []byte{41, 42})
		ageDocumentAsset(t, ctx, pool, asset.ID)

		// Tx A snapshots the body referencing asset and stays uncommitted.
		txSnap, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = txSnap.Rollback(ctx) }()
		var snapshotID string
		if err := txSnap.QueryRow(ctx, `SELECT snapshot_document_body('document_human_a')`).Scan(&snapshotID); err != nil {
			t.Fatalf("snapshot_document_body: %v", err)
		}

		// Tx B tries to remove asset from the live body concurrently; it must
		// block on Tx A's FOR SHARE lock on document_bodies instead of committing
		// ahead of Tx A and exposing the uncommitted revision to GC.
		removeDone := make(chan error, 1)
		go func() {
			_, saved, saveErr := saveDocumentBody(ctx, pool, documentBodySave{
				DocumentID: "document_human_a", BaseSeq: 2,
				State: []byte{43, 44}, StateVector: []byte{3},
				AssetIDs: []string{}, EditorIDs: []string{"actor_human_a"},
			})
			if saveErr == nil && !saved {
				saveErr = errors.New("body removal did not save")
			}
			removeDone <- saveErr
		}()

		waitDeadline := time.Now().Add(30 * time.Second)
		for {
			var waiting int
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity
				WHERE datname=current_database()
				  AND pid <> pg_backend_pid()
				  AND wait_event_type='Lock'
				  AND query LIKE '%document_bodies%'`).Scan(&waiting); err != nil {
				t.Fatal(err)
			}
			if waiting > 0 {
				break
			}
			select {
			case err := <-removeDone:
				t.Fatalf("body removal did not wait on uncommitted snapshot FOR SHARE lock: err=%v", err)
			default:
			}
			if time.Now().After(waitDeadline) {
				t.Fatal("timed out waiting for body removal to block on snapshot FOR SHARE lock")
			}
			time.Sleep(10 * time.Millisecond)
		}

		// GC must skip the document while Tx A holds the shared snapshot fence.
		collector := document.NewAssetCollector(service, document.AssetCollectorOptions{
			UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond,
		})
		if worked, err := collector.RunOne(ctx); err != nil || worked {
			t.Fatalf("GC ran while snapshot tx was uncommitted: worked=%t err=%v", worked, err)
		}
		if err := txSnap.Commit(ctx); err != nil {
			t.Fatal(err)
		}

		select {
		case err := <-removeDone:
			if err != nil {
				t.Fatalf("body removal after snapshot commit: %v", err)
			}
		case <-time.After(30 * time.Second):
			t.Fatal("timed out waiting for body removal after snapshot commit")
		}
		if worked, err := collector.RunOne(ctx); err != nil || worked {
			t.Fatalf("GC deleted asset referenced by committed snapshot %s: worked=%t err=%v", snapshotID, worked, err)
		}
		if status := queryDocumentAssetStatus(t, ctx, pool, asset.ID); status != "available" {
			t.Fatalf("asset status=%q, want available", status)
		}
	})

	t.Run("repeatable_read_stale_snapshot_aborts_after_removal_and_gc", func(t *testing.T) {
		ctx := t.Context()
		_, pool, objects := newUnifiedDocumentSemanticMutationFixture(t)
		service := document.NewWithObjectStore(pool, objects)
		service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		asset := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", "rr-snap.bin", "rr-snap-1", []byte("rr-snap-bytes"))
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 1, []string{asset.ID}, []byte{45, 46})
		ageDocumentAsset(t, ctx, pool, asset.ID)

		// Tx A establishes a REPEATABLE READ snapshot while asset is still live.
		txRR, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = txRR.Rollback(ctx) }()
		var seqBefore int64
		if err := txRR.QueryRow(ctx, `SELECT seq FROM document_bodies WHERE document_id='document_human_a'`).Scan(&seqBefore); err != nil {
			t.Fatal(err)
		}

		// Tx B removes asset from the live body and GC deletes it.
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 2, []string{}, []byte{47, 48})
		collector := document.NewAssetCollector(service, document.AssetCollectorOptions{
			UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond,
		})
		if worked, err := collector.RunOne(ctx); err != nil || !worked {
			t.Fatalf("GC collection worked=%t err=%v", worked, err)
		}

		// Tx A's stale REPEATABLE READ snapshot must abort with SQLSTATE 40001
		// instead of committing a revision referencing the deleted asset.
		var snapshotID string
		err = txRR.QueryRow(ctx, `SELECT snapshot_document_body('document_human_a')`).Scan(&snapshotID)
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "40001" {
			t.Fatalf("stale REPEATABLE READ snapshot err=%v, want SQLSTATE 40001", err)
		}
	})

	t.Run("in_flight_body_save_fence_defers_gc_immediately", func(t *testing.T) {
		ctx := t.Context()
		_, pool, objects := newUnifiedDocumentSemanticMutationFixture(t)
		service := document.NewWithObjectStore(pool, objects)
		service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		asset := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", "race-body.bin", "race-body-1", []byte("race-body-bytes"))
		ageDocumentAsset(t, ctx, pool, asset.ID)

		// Mixed-version writer test: issue a bare legacy UPDATE document_bodies
		// without taking any client-side advisory lock. The PostgreSQL trigger
		// itself acquires the shared per-Document GC advisory lock and blocks GC
		// while the transaction remains uncommitted.
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback(ctx) }()
		if _, err := tx.Exec(ctx, `UPDATE document_bodies
			SET seq=seq+1,asset_ids=ARRAY[$2::text],updated_at=clock_timestamp()
			WHERE document_id=$1`, "document_human_a", asset.ID); err != nil {
			t.Fatal(err)
		}

		collector := document.NewAssetCollector(service, document.AssetCollectorOptions{
			UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond,
		})
		if worked, err := collector.RunOne(ctx); err != nil || worked {
			t.Fatalf("collector bypassed database trigger fence on legacy body save: worked=%t err=%v", worked, err)
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		if worked, err := collector.RunOne(ctx); err != nil || worked {
			t.Fatalf("collector deleted committed attached asset: worked=%t err=%v", worked, err)
		}
		if status := queryDocumentAssetStatus(t, ctx, pool, asset.ID); status != "available" {
			t.Fatalf("asset status=%q, want available", status)
		}
	})

	t.Run("rejects_legacy_and_new_body_save_attaching_asset_during_objects_delete", func(t *testing.T) {
		ctx := t.Context()
		_, pool, rawObjects := newUnifiedDocumentSemanticMutationFixture(t)
		blockingDelete := &blockingDeleteObjectStore{
			ObjectStore: rawObjects,
			started:     make(chan struct{}),
			release:     make(chan struct{}),
		}
		service := document.NewWithObjectStore(pool, blockingDelete)
		service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		asset := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", "post-confirm.bin", "post-confirm-1", []byte("post-confirm-bytes"))
		ageDocumentAsset(t, ctx, pool, asset.ID)

		collector := document.NewAssetCollector(service, document.AssetCollectorOptions{
			UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond,
		})
		done := make(chan error, 1)
		go func() {
			worked, err := collector.RunOne(ctx)
			if err == nil && !worked {
				err = errors.New("collector found no candidate")
			}
			done <- err
		}()

		// Pause after confirmUnreferencedOrRecover committed, right inside objects.Delete.
		waitSignal(t, blockingDelete.started, "objects.Delete")

		// A legacy unfenced Runtime writer (no advisory lock, no status WHERE predicate)
		// must still be rejected by the PostgreSQL trigger with SQLSTATE 23514 so
		// even older Runtimes treat it as a permanent data rejection.
		_, legacyErr := pool.Exec(ctx, `UPDATE document_bodies SET
			seq=seq+1,state=$2,state_vector=$3,asset_ids=$4::text[],updated_at=clock_timestamp()
			WHERE document_id=$1 AND seq=1`, "document_human_a", []byte{71, 72}, []byte{7}, []string{asset.ID})
		var pgErr *pgconn.PgError
		if !errors.As(legacyErr, &pgErr) || pgErr.Code != "23514" || pgErr.ConstraintName != "document_bodies_available_assets" {
			t.Fatalf("legacy body save attaching deleting asset err=%v, want 23514/document_bodies_available_assets", legacyErr)
		}

		// The new Runtime persistence-boundary save statement also returns 0 rows cleanly.
		saveTx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = saveTx.Rollback(ctx) }()
		if _, err := saveTx.Exec(ctx, `SELECT pg_advisory_xact_lock_shared(hashtextextended('document_asset_gc:document_human_a',0))`); err != nil {
			t.Fatal(err)
		}
		tag, err := saveTx.Exec(ctx, `UPDATE document_bodies SET
			seq=seq+1,state=$2,state_vector=$3,asset_ids=$4::text[],updated_at=clock_timestamp()
			WHERE document_id=$1 AND seq=1
			  AND EXISTS (SELECT 1 FROM documents WHERE id=$1 AND status='active' AND format='blocknote')
			  AND NOT EXISTS (
				SELECT 1 FROM unnest($4::text[]) AS ref(id)
				WHERE NOT (ref.id=ANY(document_bodies.asset_ids))
				  AND NOT EXISTS (
					SELECT 1 FROM document_assets asset
					WHERE asset.document_id=$1 AND asset.id=ref.id AND asset.status='available'
				  )
			  )`, "document_human_a", []byte{71, 72}, []byte{7}, []string{asset.ID})
		if err != nil {
			t.Fatal(err)
		}
		if tag.RowsAffected() != 0 {
			t.Fatalf("persistence-boundary save attached deleting asset: rows=%d, want 0", tag.RowsAffected())
		}
		if err := saveTx.Commit(ctx); err != nil {
			t.Fatal(err)
		}

		close(blockingDelete.release)
		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("collector err=%v", err)
			}
		case <-time.After(30 * time.Second):
			t.Fatal("timed out waiting for collector")
		}
		if status := queryDocumentAssetStatus(t, ctx, pool, asset.ID); status != "deleted" {
			t.Fatalf("asset status=%q, want deleted", status)
		}
	})

	t.Run("confirmed_absent_object_never_reverts_to_available_when_fence_busy_or_referenced", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()

		t.Run("fence_busy_defers_to_gc_pending", func(t *testing.T) {
			_, pool, rawObjects := newUnifiedDocumentSemanticMutationFixture(t)
			setupService := document.NewWithObjectStore(pool, rawObjects)
			setupService.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})
			asset := uploadAvailableDocumentAsset(t, ctx, pool, setupService, "document_human_a", "absent-busy.bin", "absent-busy-1", []byte("absent-busy-bytes"))
			ageDocumentAsset(t, ctx, pool, asset.ID)
			if err := rawObjects.Delete(ctx, asset.ContentObjectID); err != nil {
				t.Fatal(err)
			}

			negStore := &blockingNotExistHeadObjectStore{
				ObjectStore: rawObjects,
				headStarted: make(chan struct{}),
				headRelease: make(chan struct{}),
			}
			collector := document.NewAssetCollector(
				document.NewWithObjectStore(pool, negStore),
				document.AssetCollectorOptions{UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond},
			)
			done := make(chan error, 1)
			go func() {
				_, err := collector.RunOne(ctx)
				done <- err
			}()
			waitSignal(t, negStore.headStarted, "absent busy Head")

			fenceTx, err := pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = fenceTx.Rollback(ctx) }()
			if _, err := fenceTx.Exec(ctx, `SELECT pg_advisory_xact_lock_shared(hashtextextended('document_asset_gc:document_human_a',0))`); err != nil {
				t.Fatal(err)
			}
			close(negStore.headRelease)
			select {
			case err := <-done:
				if err != nil {
					t.Fatalf("collector err=%v", err)
				}
			case <-time.After(20 * time.Second):
				t.Fatal("timed out waiting for absent busy collector")
			}
			if status := queryDocumentAssetStatus(t, ctx, pool, asset.ID); status != "gc_pending" {
				t.Fatalf("confirmed-absent asset under busy fence status=%q, want gc_pending (must never revert to available)", status)
			}
		})

		t.Run("referenced_absent_object_marks_deleted_without_calling_delete", func(t *testing.T) {
			_, pool, rawObjects := newUnifiedDocumentSemanticMutationFixture(t)
			setupService := document.NewWithObjectStore(pool, rawObjects)
			setupService.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})
			asset := uploadAvailableDocumentAsset(t, ctx, pool, setupService, "document_human_a", "absent-ref.bin", "absent-ref-1", []byte("absent-ref-bytes"))
			ageDocumentAsset(t, ctx, pool, asset.ID)
			if err := rawObjects.Delete(ctx, asset.ContentObjectID); err != nil {
				t.Fatal(err)
			}

			negStore := &blockingNotExistHeadObjectStore{
				ObjectStore: rawObjects,
				headStarted: make(chan struct{}),
				headRelease: make(chan struct{}),
			}
			collector := document.NewAssetCollector(
				document.NewWithObjectStore(pool, negStore),
				document.AssetCollectorOptions{UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond},
			)
			done := make(chan error, 1)
			go func() {
				_, err := collector.RunOne(ctx)
				done <- err
			}()
			waitSignal(t, negStore.headStarted, "absent ref Head")

			manifest := fmt.Sprintf(`[{"asset_id":%q,"sha256":%q,"size_bytes":%d}]`,
				asset.ID, unifiedDocumentDigest([]byte("absent-ref-bytes")), len("absent-ref-bytes"))
			if _, err := pool.Exec(ctx, `INSERT INTO document_revisions(
				id,tenant_id,document_id,persisted_seq,state_vector,full_state_fingerprint,
				state_status,state_bytes,state_bytes_sha256,asset_manifest,created_by_actor_id,
				history_trigger,history_contributor_ids,history_recorded_at
			) VALUES(
				'revision_absent_ref','tenant_document_a','document_human_a',12,'\x0c',repeat('c',64),
				'available','\x0c',$1,$2::jsonb,'actor_human_a',
				'manual',ARRAY['actor_human_a'],clock_timestamp()
			)`, unifiedDocumentDigest([]byte{12}), manifest); err != nil {
				t.Fatal(err)
			}
			close(negStore.headRelease)
			select {
			case err := <-done:
				if err != nil {
					t.Fatalf("collector err=%v", err)
				}
			case <-time.After(20 * time.Second):
				t.Fatal("timed out waiting for absent referenced collector")
			}
			if status := queryDocumentAssetStatus(t, ctx, pool, asset.ID); status != "deleted" {
				t.Fatalf("confirmed-absent referenced asset status=%q, want deleted", status)
			}
			if got := negStore.deletes.Load(); got != 0 {
				t.Fatalf("Delete called %d times for referenced confirmed-absent object, want 0", got)
			}
		})
	})

	t.Run("reclaimed_unreferenced_deleting_claim_defers_to_gc_pending_without_23514_and_clears_available_metadata", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		_, pool, rawObjects := newUnifiedDocumentSemanticMutationFixture(t)
		setupService := document.NewWithObjectStore(pool, rawObjects)
		setupService.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		// Part A: reclaimed stale unreferenced 'deleting' row hitting !locked
		// in confirmUnreferencedOrRecover must defer to gc_pending without 23514.
		staleAsset := uploadAvailableDocumentAsset(t, ctx, pool, setupService, "document_human_a", "reclaim-busy.bin", "reclaim-busy-1", []byte("reclaim-busy-bytes"))
		ageDocumentAsset(t, ctx, pool, staleAsset.ID)
		if _, err := pool.Exec(ctx, `UPDATE document_assets
			SET status='deleting',deleting_at=clock_timestamp()-interval '1 hour',
			    deletion_result='pending',updated_at=clock_timestamp()-interval '1 hour'
			WHERE id=$1`, staleAsset.ID); err != nil {
			t.Fatal(err)
		}
		blockStore := &countingDeleteObjectStore{
			ObjectStore: rawObjects,
			headStarted: make(chan struct{}),
			headRelease: make(chan struct{}),
		}
		collector := document.NewAssetCollector(
			document.NewWithObjectStore(pool, blockStore),
			document.AssetCollectorOptions{UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond},
		)
		done := make(chan error, 1)
		go func() {
			_, err := collector.RunOne(ctx)
			done <- err
		}()
		waitSignal(t, blockStore.headStarted, "reclaimed deleting Head")

		fenceTx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = fenceTx.Rollback(ctx) }()
		if _, err := fenceTx.Exec(ctx, `SELECT pg_advisory_xact_lock_shared(hashtextextended('document_asset_gc:document_human_a',0))`); err != nil {
			t.Fatal(err)
		}
		close(blockStore.headRelease)
		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("reclaimed unreferenced deleting deferral failed (expected clean gc_pending, not 23514): %v", err)
			}
		case <-time.After(20 * time.Second):
			t.Fatal("timed out waiting for reclaimed deleting deferral")
		}
		if err := fenceTx.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
		if status := queryDocumentAssetStatus(t, ctx, pool, staleAsset.ID); status != "gc_pending" {
			t.Fatalf("reclaimed unreferenced deleting asset status=%q, want gc_pending", status)
		}

		// Part B: releasing an 'available' claim after a transient Head error
		// must clear deletion_identity, deletion_result, and deleting_at.
		availAsset := uploadAvailableDocumentAsset(t, ctx, pool, setupService, "document_human_a", "clean-meta.bin", "clean-meta-1", []byte("clean-meta-bytes"))
		ageDocumentAsset(t, ctx, pool, availAsset.ID)
		// Mark staleAsset deleted first so RunOne picks availAsset.
		if _, err := pool.Exec(ctx, `UPDATE document_assets SET status='deleted',deleted_at=clock_timestamp(),deletion_result='confirmed_absent' WHERE id=$1`, staleAsset.ID); err != nil {
			t.Fatal(err)
		}
		failHeadCollector := document.NewAssetCollector(
			document.NewWithObjectStore(pool, &failingHeadObjectStore{
				ObjectStore: rawObjects,
				headErr:     errors.New("transient head error"),
			}),
			document.AssetCollectorOptions{UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond, RetryCooldown: time.Minute},
		)
		if _, err := failHeadCollector.RunOne(ctx); err == nil {
			t.Fatal("expected Head error from failHeadCollector")
		}
		var status string
		var delIdentity, delResult *string
		var deletingAt *time.Time
		if err := pool.QueryRow(ctx, `SELECT status,deletion_identity,deletion_result,deleting_at
			FROM document_assets WHERE id=$1`, availAsset.ID).Scan(&status, &delIdentity, &delResult, &deletingAt); err != nil {
			t.Fatal(err)
		}
		if status != "available" || delIdentity != nil || delResult != nil || deletingAt != nil {
			t.Fatalf("released available asset metadata dirty: status=%q identity=%v result=%v deleting_at=%v",
				status, delIdentity, delResult, deletingAt)
		}
	})

	t.Run("pre_pr_duplicated_asset_with_null_available_at_recovers_from_gc_pending", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		_, pool, rawObjects := newUnifiedDocumentSemanticMutationFixture(t)
		service := document.NewWithObjectStore(pool, rawObjects)
		service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		asset := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", "null-avail.bin", "null-avail-1", []byte("null-avail-bytes"))
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 1, []string{asset.ID}, []byte{61, 62})
		if _, err := service.CreateHistoryCheckpoint(ctx, document.CreateHistoryCheckpointInput{
			AccountID: "account_document_a", DocumentID: "document_human_a",
		}); err != nil {
			t.Fatal(err)
		}
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 2, []string{}, []byte{63, 64})
		// Simulate a pre-PR / rolling-deploy duplicated asset whose available_at
		// and stored_at were NULL and that landed in gc_pending.
		if _, err := pool.Exec(ctx, `UPDATE document_assets
			SET status='gc_pending',available_at=NULL,stored_at=NULL,
			    gc_after=clock_timestamp()-interval '1 minute'
			WHERE id=$1`, asset.ID); err != nil {
			t.Fatal(err)
		}
		collector := document.NewAssetCollector(service, document.AssetCollectorOptions{
			UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond,
		})
		if worked, err := collector.RunOne(ctx); err != nil || !worked {
			t.Fatalf("collector failed to recover NULL available_at gc_pending asset: worked=%t err=%v", worked, err)
		}
		var status string
		var availableAt *time.Time
		if err := pool.QueryRow(ctx, `SELECT status,available_at FROM document_assets WHERE id=$1`, asset.ID).Scan(&status, &availableAt); err != nil {
			t.Fatal(err)
		}
		if status != "available" || availableAt == nil {
			t.Fatalf("recovered pre-PR duplicate asset status=%q available_at=%v, want available/non-nil", status, availableAt)
		}
	})

	t.Run("late_failed_upload_cleanup_preserves_quarantined_object", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		_, pool, rawObjects := newUnifiedDocumentSemanticMutationFixture(t)
		service := document.NewWithObjectStore(pool, rawObjects)
		service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		contents := []byte("quarantine-forensic-bytes")
		digest := sha256.Sum256(contents)
		planned, err := service.PlanAsset(ctx, document.PlanAssetInput{
			AccountID: "account_document_a", DocumentID: "document_human_a",
			Filename: "quarantine-race.bin", MediaType: "application/octet-stream",
			SHA256: hex.EncodeToString(digest[:]), SizeBytes: int64(len(contents)),
			IdempotencyKey: "quarantine-race-1",
		})
		if err != nil {
			t.Fatal(err)
		}

		reader, writer := io.Pipe()
		t.Cleanup(func() { _ = writer.CloseWithError(context.Canceled) })
		uploadDone := make(chan error, 1)
		go func() {
			_, uploadErr := service.UploadAsset(ctx, document.UploadAssetInput{
				AccountID: "account_document_a", AssetID: planned.Asset.ID,
				Contents: reader,
			})
			uploadDone <- uploadErr
		}()
		if _, err := writer.Write(contents[:1]); err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(20 * time.Second)
		for {
			var leased bool
			if err := pool.QueryRow(ctx, `SELECT upload_attempt_id IS NOT NULL FROM document_assets WHERE id=$1`, planned.Asset.ID).Scan(&leased); err != nil {
				t.Fatal(err)
			}
			if leased {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("timed out waiting for upload lease")
			}
			time.Sleep(10 * time.Millisecond)
		}
		// Quarantine the asset while keeping upload_attempt_id set (matching
		// GC quarantine) before the streaming upload finishes PutIfAbsent.
		if _, err := pool.Exec(ctx, `UPDATE document_assets
			SET status='quarantined',quarantined_at=clock_timestamp(),failure_code='delete_hash_conflict'
			WHERE id=$1`, planned.Asset.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := writer.Write(contents[1:]); err != nil {
			t.Fatal(err)
		}
		if err := writer.Close(); err != nil {
			t.Fatal(err)
		}
		select {
		case err := <-uploadDone:
			if !errors.Is(err, document.ErrAssetUnavailable) {
				t.Fatalf("upload against quarantined row err=%v, want ErrAssetUnavailable", err)
			}
		case <-time.After(20 * time.Second):
			t.Fatal("timed out waiting for quarantined upload")
		}
		var objectID string
		if err := pool.QueryRow(ctx, `SELECT content_object_id FROM document_assets WHERE id=$1`, planned.Asset.ID).Scan(&objectID); err != nil {
			t.Fatal(err)
		}
		if _, err := rawObjects.Head(ctx, objectID); err != nil {
			t.Fatalf("cleanupFailedAssetUpload deleted quarantined forensic object: %v", err)
		}
	})

	t.Run("guard_document_asset_gc_deletion_blocks_legacy_collector_on_retained_revision", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		_, pool, objects := newUnifiedDocumentSemanticMutationFixture(t)
		service := document.NewWithObjectStore(pool, objects)
		service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		asset := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", "legacy-gc.bin", "legacy-gc-1", []byte("legacy-gc-bytes"))
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 1, []string{asset.ID}, []byte{55, 56})
		if _, err := service.CreateHistoryCheckpoint(ctx, document.CreateHistoryCheckpointInput{
			AccountID: "account_document_a", DocumentID: "document_human_a",
		}); err != nil {
			t.Fatal(err)
		}
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 2, []string{}, []byte{57, 58})
		ageDocumentAsset(t, ctx, pool, asset.ID)

		// Simulate an older TeamHub collector during rolling deployment that
		// only checked document_bodies and attempts to mark the revision-retained
		// asset deleting/deleted. The PostgreSQL trigger must block it.
		_, err := pool.Exec(ctx, `UPDATE document_assets SET status='deleting' WHERE id=$1`, asset.ID)
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "23514" || pgErr.ConstraintName != "document_assets_gc_unreferenced" {
			t.Fatalf("legacy collector UPDATE on revision-retained asset err=%v, want 23514/document_assets_gc_unreferenced", err)
		}
		if status := queryDocumentAssetStatus(t, ctx, pool, asset.ID); status != "available" {
			t.Fatalf("asset status=%q after blocked legacy claim, want available", status)
		}

		// Also verify an unreferenced asset cannot be claimed by an older
		// collector while a concurrent writer holds the shared GC advisory lock.
		unreferenced := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", "legacy-fenced.bin", "legacy-gc-2", []byte("legacy-fenced-bytes"))
		ageDocumentAsset(t, ctx, pool, unreferenced.ID)
		writerTx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = writerTx.Rollback(ctx) }()
		if _, err := writerTx.Exec(ctx, `SELECT pg_advisory_xact_lock_shared(hashtextextended('document_asset_gc:document_human_a',0))`); err != nil {
			t.Fatal(err)
		}
		_, err = pool.Exec(ctx, `UPDATE document_assets SET status='deleting' WHERE id=$1`, unreferenced.ID)
		if !errors.As(err, &pgErr) || pgErr.Code != "23514" || pgErr.ConstraintName != "document_assets_gc_unreferenced" {
			t.Fatalf("legacy collector UPDATE under active GC fence err=%v, want 23514/document_assets_gc_unreferenced", err)
		}
		if err := writerTx.Rollback(ctx); err != nil {
			t.Fatal(err)
		}

		// Simulate a stale 'deleting' row that is referenced by a retained
		// revision: an older TeamHub worker running origin/main's exact
		// deleting -> deleting reclaim CTE or deleting -> deleted finish
		// statement must be blocked by guard_document_asset_gc_deletion, while
		// the new collector recovers it safely to 'available'.
		staleAsset := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", "legacy-stale-del.bin", "legacy-gc-3", []byte("legacy-stale-del-bytes"))
		ageDocumentAsset(t, ctx, pool, staleAsset.ID)
		if _, err := pool.Exec(ctx, `UPDATE document_assets
			SET status='deleting',deleting_at=clock_timestamp()-interval '1 hour',
			    deletion_result='pending',updated_at=clock_timestamp()-interval '1 hour'
			WHERE id=$1`, staleAsset.ID); err != nil {
			t.Fatal(err)
		}
		staleManifest := fmt.Sprintf(`[{"asset_id":%q,"sha256":%q,"size_bytes":%d}]`,
			staleAsset.ID, unifiedDocumentDigest([]byte("legacy-stale-del-bytes")), len("legacy-stale-del-bytes"))
		if _, err := pool.Exec(ctx, `INSERT INTO document_revisions(
			id,tenant_id,document_id,persisted_seq,state_vector,full_state_fingerprint,
			state_status,state_bytes,state_bytes_sha256,asset_manifest,created_by_actor_id,
			history_trigger,history_contributor_ids,history_recorded_at
		) VALUES(
			'revision_legacy_stale_deleting','tenant_document_a','document_human_a',11,'\x0b',repeat('b',64),
			'available','\x0b',$1,$2::jsonb,'actor_human_a',
			'manual',ARRAY['actor_human_a'],clock_timestamp()
		)`, unifiedDocumentDigest([]byte{11}), staleManifest); err != nil {
			t.Fatal(err)
		}
		// Run origin/main's legacy reclaim CTE (deleting -> deleting).
		_, err = pool.Exec(ctx, `WITH candidate AS (
			SELECT asset.id FROM document_assets asset
			WHERE asset.id=$1 AND asset.status='deleting'
			  AND asset.updated_at <= clock_timestamp()-interval '5 minutes'
			FOR UPDATE OF asset SKIP LOCKED LIMIT 1
		)
		UPDATE document_assets asset SET status='deleting',
			deletion_result='pending',updated_at=clock_timestamp()
		FROM candidate WHERE asset.id=candidate.id`, staleAsset.ID)
		if !errors.As(err, &pgErr) || pgErr.Code != "23514" || pgErr.ConstraintName != "document_assets_gc_unreferenced" {
			t.Fatalf("legacy deleting->deleting reclaim on referenced asset err=%v, want 23514/document_assets_gc_unreferenced", err)
		}
		// Run origin/main's legacy finish UPDATE (deleting -> deleted).
		_, err = pool.Exec(ctx, `UPDATE document_assets SET status='deleted',
			deleted_at=clock_timestamp(),deletion_result='confirmed_absent',updated_at=clock_timestamp()
			WHERE id=$1 AND status='deleting'`, staleAsset.ID)
		if !errors.As(err, &pgErr) || pgErr.Code != "23514" || pgErr.ConstraintName != "document_assets_gc_unreferenced" {
			t.Fatalf("legacy deleting->deleted finish on referenced asset err=%v, want 23514/document_assets_gc_unreferenced", err)
		}
		// The new collector claims it via gc_pending and restores it to available.
		collector := document.NewAssetCollector(service, document.AssetCollectorOptions{
			UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond,
		})
		if runErr := collector.RunSweep(ctx); runErr != nil {
			t.Fatalf("new collector failed to recover stale deleting referenced asset: err=%v", runErr)
		}
		if status := queryDocumentAssetStatus(t, ctx, pool, staleAsset.ID); status != "available" {
			t.Fatalf("recovered stale asset status=%q, want available", status)
		}
		if _, err := objects.Head(ctx, staleAsset.ContentObjectID); err != nil {
			t.Fatalf("recovered stale asset object missing: %v", err)
		}
	})

	t.Run("repeatable_read_collector_rejected_by_gc_deletion_guard", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		_, pool, objects := newUnifiedDocumentSemanticMutationFixture(t)
		service := document.NewWithObjectStore(pool, objects)
		service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		asset := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", "rr-gc.bin", "rr-gc-key-1", []byte("rr-gc-bytes"))
		ageDocumentAsset(t, ctx, pool, asset.ID)

		// Establish a REPEATABLE READ snapshot before a writer attaches asset.
		rrCollectorTx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = rrCollectorTx.Rollback(ctx) }()
		var initialStatus string
		if err := rrCollectorTx.QueryRow(ctx, `SELECT status FROM document_assets WHERE id=$1`, asset.ID).Scan(&initialStatus); err != nil {
			t.Fatal(err)
		}

		// A READ COMMITTED writer attaches the asset and commits.
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 1, []string{asset.ID}, []byte{65, 66})

		// The stale REPEATABLE READ collector must be rejected by the DB guard
		// instead of reading its stale snapshot and claiming the referenced asset.
		_, err = rrCollectorTx.Exec(ctx, `UPDATE document_assets SET status='deleting',updated_at=clock_timestamp() WHERE id=$1`, asset.ID)
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "23514" || pgErr.ConstraintName != "document_assets_gc_unreferenced" {
			t.Fatalf("REPEATABLE READ collector claim err=%v, want 23514/document_assets_gc_unreferenced", err)
		}
	})

	t.Run("repeatable_read_attachment_aborts_after_concurrent_gc_claim", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		_, pool, objects := newUnifiedDocumentSemanticMutationFixture(t)
		service := document.NewWithObjectStore(pool, objects)
		service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		asset := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", "rr-attach.bin", "rr-attach-1", []byte("rr-attach-bytes"))
		ageDocumentAsset(t, ctx, pool, asset.ID)

		// Establish a REPEATABLE READ snapshot while asset is still available
		// and document_bodies remains untouched.
		txRR, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = txRR.Rollback(ctx) }()
		var seenStatus string
		if err := txRR.QueryRow(ctx, `SELECT status FROM document_assets WHERE id=$1`, asset.ID).Scan(&seenStatus); err != nil {
			t.Fatal(err)
		}
		if seenStatus != "available" {
			t.Fatalf("initial snapshot status=%q, want available", seenStatus)
		}

		// GC collects the unreferenced asset without modifying document_bodies.
		collector := document.NewAssetCollector(service, document.AssetCollectorOptions{
			UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond,
		})
		if worked, err := collector.RunOne(ctx); err != nil || !worked {
			t.Fatalf("collector worked=%t err=%v, want true/nil", worked, err)
		}

		// Attaching the deleted asset under the stale REPEATABLE READ snapshot
		// must abort with 40001 via the trigger's FOR SHARE lookup instead of
		// committing a dangling reference.
		_, err = txRR.Exec(ctx, `UPDATE document_bodies
			SET seq=seq+1,asset_ids=ARRAY[$2::text],updated_at=clock_timestamp()
			WHERE document_id=$1`, "document_human_a", asset.ID)
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "40001" {
			t.Fatalf("REPEATABLE READ body attach after GC err=%v, want SQLSTATE 40001", err)
		}
	})

	t.Run("collector_cleans_crashed_planned_upload_staging_files", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		artifactRoot := t.TempDir()
		_, pool, _ := newUnifiedDocumentSemanticMutationFixture(t)
		objects, err := artifactstore.NewLocalStore(artifactRoot, 32<<20)
		if err != nil {
			t.Fatal(err)
		}
		service := document.NewWithObjectStore(pool, objects)
		service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		contents := []byte("crashed-planned-upload-bytes")
		digest := sha256.Sum256(contents)
		planned, err := service.PlanAsset(ctx, document.PlanAssetInput{
			AccountID: "account_document_a", DocumentID: "document_human_a",
			Filename: "crashed.bin", MediaType: "application/octet-stream",
			SHA256: hex.EncodeToString(digest[:]), SizeBytes: int64(len(contents)),
			IdempotencyKey: "crashed-planned-1",
		})
		if err != nil {
			t.Fatal(err)
		}
		var objectID string
		if err := pool.QueryRow(ctx, `UPDATE document_assets SET
			upload_attempt_count=1,
			upload_attempt_id='attempt_crashed',
			upload_lease_token_hash=decode(repeat('aa',32),'hex'),
			upload_started_at=clock_timestamp()-interval '2 hours',
			upload_lease_expires_at=clock_timestamp()-interval '1 hour'
			WHERE id=$1 RETURNING content_object_id`, planned.Asset.ID).Scan(&objectID); err != nil {
			t.Fatal(err)
		}
		stagingPath := filepath.Join(artifactRoot, ".stable-upload-"+objectID+"-crashed")
		if err := os.WriteFile(stagingPath, contents, 0o600); err != nil {
			t.Fatal(err)
		}
		time.Sleep(5 * time.Millisecond)

		collector := document.NewAssetCollector(service, document.AssetCollectorOptions{
			UploadStagingRetention: time.Millisecond, AssetGCGrace: time.Hour,
		})
		if worked, err := collector.RunOne(ctx); err != nil || !worked {
			t.Fatalf("collector worked=%t err=%v, want true/nil", worked, err)
		}
		if status := queryDocumentAssetStatus(t, ctx, pool, planned.Asset.ID); status != "deleted" {
			t.Fatalf("crashed planned asset status=%q, want deleted", status)
		}
		if _, err := os.Stat(stagingPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("crashed staging file %s still present: err=%v", stagingPath, err)
		}
	})

	t.Run("run_sweep_skips_contended_row_without_blocking_independent_asset", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		_, pool, rawObjects := newUnifiedDocumentSemanticMutationFixture(t)
		setupService := document.NewWithObjectStore(pool, rawObjects)
		setupService.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		contended := uploadAvailableDocumentAsset(t, ctx, pool, setupService, "document_human_a", "contended.bin", "contended-1", []byte("contended-bytes"))
		time.Sleep(5 * time.Millisecond)
		independent := uploadAvailableDocumentAsset(t, ctx, pool, setupService, "document_human_a", "independent.bin", "independent-1", []byte("independent-bytes"))
		ageDocumentAsset(t, ctx, pool, contended.ID)
		ageDocumentAsset(t, ctx, pool, independent.ID)

		blockedObjects := &selectiveBlockHeadObjectStore{
			ObjectStore: rawObjects,
			blockKey:    contended.ContentObjectID,
			started:     make(chan struct{}),
			release:     make(chan struct{}),
		}
		collector := document.NewAssetCollector(
			document.NewWithObjectStore(pool, blockedObjects),
			document.AssetCollectorOptions{UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond},
		)
		sweepDone := make(chan error, 1)
		go func() {
			sweepDone <- collector.RunSweep(ctx)
		}()

		waitSignal(t, blockedObjects.started, "contended candidate Head")
		// Hold a row lock on contended while confirmUnreferencedOrRecover runs;
		// RunSweep must defer contended without waiting and still collect independent.
		lockTx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = lockTx.Rollback(ctx) }()
		var lockedID string
		if err := lockTx.QueryRow(ctx, `SELECT id FROM document_assets WHERE id=$1 FOR UPDATE`, contended.ID).Scan(&lockedID); err != nil {
			t.Fatal(err)
		}
		close(blockedObjects.release)

		select {
		case err := <-sweepDone:
			if err != nil {
				t.Fatalf("RunSweep with contended first candidate failed: %v", err)
			}
		case <-time.After(15 * time.Second):
			t.Fatal("RunSweep blocked on contended candidate instead of skipping nonblockingly")
		}
		if status := queryDocumentAssetStatus(t, ctx, pool, independent.ID); status != "deleted" {
			t.Fatalf("independent asset status=%q, want deleted", status)
		}
		if _, err := rawObjects.Head(ctx, contended.ContentObjectID); err != nil {
			t.Fatalf("contended asset object was deleted while row lock was held: %v", err)
		}
	})

	t.Run("mixed_agent_send_with_existing_document_and_upload_does_not_deadlock_semantic_mutation", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		db, pool, objects := newUnifiedDocumentSemanticMutationFixture(t)
		insertUnifiedDocumentRoomSemanticMutationBinding(t, ctx, db)

		issued, err := agentcredential.New(pool).IssueManaged(ctx, "agent_document_a", "mixed-send-lock-order")
		if err != nil {
			t.Fatal(err)
		}
		principal, err := agentcredential.Authenticate(ctx, pool, issued.AccessToken)
		if err != nil {
			t.Fatal(err)
		}

		// Pause ApplySemanticMutation right after runtime.Apply commits so it
		// holds agent_registrations FOR SHARE and is about to lock documents
		// and document_bodies inside recordHistoryPointTx.
		applyStarted := make(chan struct{})
		applyRelease := make(chan struct{})
		baseApply := applyToBody(pool, func(_ document.ApplyRequest, _ []byte) ([]byte, []byte, []string, []string, string, error) {
			return []byte{9, 8, 7}, []byte{2}, nil, nil, "Semantic Title", nil
		})
		docService := document.NewWithRuntime(pool, documentRuntimeStub{
			apply: func(applyCtx context.Context, req document.ApplyRequest) (document.ApplyResult, error) {
				res, applyErr := baseApply(applyCtx, req)
				if applyErr != nil {
					return res, applyErr
				}
				close(applyStarted)
				select {
				case <-applyCtx.Done():
					return document.ApplyResult{}, applyCtx.Err()
				case <-applyRelease:
				}
				return res, nil
			},
		}, objects)
		sendService := agentsendmessage.New(pool, agentauth.New(pool), docService, objects)

		uploadData := []byte("mixed-attachment-bytes")
		uploadObj, err := objects.Put(ctx, bytes.NewReader(uploadData))
		if err != nil {
			t.Fatal(err)
		}

		semDone := make(chan error, 1)
		go func() {
			_, semErr := docService.ApplySemanticMutation(ctx, semanticMutationInput(&principal, "invocation-mixed-send-lock-order"))
			semDone <- semErr
		}()
		waitSignal(t, applyStarted, "ApplySemanticMutation after runtime.Apply")

		// Send an atomic message containing an existing native Document BEFORE
		// a newly uploaded attachment. Because prepareAtomic now locks
		// agent_registrations FOR UPDATE before snapshotting document_human_a,
		// it waits cleanly on agent_registrations without locking document_bodies
		// first and deadlocking against ApplySemanticMutation.
		sendDone := make(chan error, 1)
		go func() {
			_, sendErr := sendService.Send(
				agentauth.WithTarget(ctx, "room", "room_document_a"),
				issued.AccessToken,
				agentsendmessage.Input{
					InboxID:      "room:room_document_a",
					InvocationID: "agent-invocation-sha256:" + strings.Repeat("b", 64),
					Atomic: &agentsendmessage.AtomicInput{
						Segments: []agentsendmessage.PreparedSegment{
							{Type: "document", DocumentID: "document_human_a", Content: "Shared draft"},
							{Type: "document", UploadID: "upload_0", Mode: "file"},
						},
						Uploads: []agentsendmessage.PreparedUpload{
							{
								UploadID:             "upload_0",
								Filename:             "notes.txt",
								RepresentationFormat: "plain_text",
								MediaType:            "text/plain",
								SizeBytes:            int64(len(uploadData)),
								SHA256:               hex.EncodeToString(uploadObj.SHA256[:]),
								ObjectKey:            uploadObj.Key,
							},
						},
					},
				},
			)
			sendDone <- sendErr
		}()
		waitDeadline := time.Now().Add(20 * time.Second)
		for {
			select {
			case err := <-sendDone:
				t.Fatalf("agentsendmessage.Send returned before ApplySemanticMutation released: err=%v", err)
			default:
			}
			var waiting int
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity
				WHERE datname=current_database()
				  AND pid <> pg_backend_pid()
				  AND wait_event_type='Lock'
				  AND query LIKE '%FOR UPDATE OF registration%'`).Scan(&waiting); err != nil {
				t.Fatal(err)
			}
			if waiting > 0 {
				break
			}
			if time.Now().After(waitDeadline) {
				t.Fatal("timed out waiting for agentsendmessage.Send to block on agent_registrations")
			}
			time.Sleep(10 * time.Millisecond)
		}
		close(applyRelease)

		for _, item := range []struct {
			name string
			ch   <-chan error
		}{
			{name: "ApplySemanticMutation", ch: semDone},
			{name: "agentsendmessage.Send", ch: sendDone},
		} {
			select {
			case err := <-item.ch:
				if err != nil {
					t.Fatalf("%s failed under mixed-segment concurrency: %v", item.name, err)
				}
			case <-time.After(25 * time.Second):
				t.Fatalf("timed out waiting for %s", item.name)
			}
		}

		// Verify parallel atomic attachment sends by the same Agent do not
		// deadlock upgrading agent_registrations FOR SHARE -> FOR UPDATE, and
		// that a tree segment ordered BEFORE an existing native Document still
		// pre-snapshots the Document before acquiring Room locks.
		const parallelSends = 4
		startParallel := make(chan struct{})
		parallelErrs := make(chan error, parallelSends)
		for i := range parallelSends {
			payload := []byte(fmt.Sprintf("parallel-send-%d", i))
			obj, putErr := objects.Put(ctx, bytes.NewReader(payload))
			if putErr != nil {
				t.Fatal(putErr)
			}
			invID := fmt.Sprintf("agent-invocation-sha256:%064x", i+100)
			go func(idx int, data []byte, key string, sha string, invocation string) {
				<-startParallel
				var segs []agentsendmessage.PreparedSegment
				if idx%2 == 0 {
					segs = []agentsendmessage.PreparedSegment{
						{
							Type:     "document",
							Mode:     "tree",
							RootName: fmt.Sprintf("tree-%d", idx),
							Entries: []agentsendmessage.PreparedTreeEntry{
								{Kind: "file", RelativePath: "readme.txt", UploadID: "upload_0"},
							},
						},
						{Type: "document", DocumentID: "document_human_a", Content: "Shared draft"},
					}
				} else {
					segs = []agentsendmessage.PreparedSegment{
						{Type: "document", DocumentID: "document_human_a", Content: "Shared draft"},
						{Type: "document", UploadID: "upload_0", Mode: "file"},
					}
				}
				_, err := sendService.Send(
					agentauth.WithTarget(ctx, "room", "room_document_a"),
					issued.AccessToken,
					agentsendmessage.Input{
						InboxID:      "room:room_document_a",
						InvocationID: invocation,
						Atomic: &agentsendmessage.AtomicInput{
							Segments: segs,
							Uploads: []agentsendmessage.PreparedUpload{
								{
									UploadID:             "upload_0",
									Filename:             fmt.Sprintf("file-%d.txt", idx),
									RepresentationFormat: "plain_text",
									MediaType:            "text/plain",
									SizeBytes:            int64(len(data)),
									SHA256:               sha,
									ObjectKey:            key,
								},
							},
						},
					},
				)
				parallelErrs <- err
			}(i, payload, obj.Key, hex.EncodeToString(obj.SHA256[:]), invID)
		}
		close(startParallel)
		for range parallelSends {
			select {
			case err := <-parallelErrs:
				if err != nil {
					t.Fatalf("parallel agentsendmessage.Send failed: %v", err)
				}
			case <-time.After(25 * time.Second):
				t.Fatal("timed out waiting for parallel agentsendmessage.Send")
			}
		}

		// Deterministic PostgreSQL lock-order proof for atomic.go's materialized
		// documents FOR SHARE CTE: hold documents FOR NO KEY UPDATE first (like
		// ReplaceMarkdown), let real agentsendmessage.Send block on FOR SHARE OF d,
		// then lock document_bodies FOR NO KEY UPDATE inside the first tx. If
		// snapshot_document_body had executed before FOR SHARE OF d, PostgreSQL
		// would immediately abort with SQLSTATE 40P01.
		docLockTx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = docLockTx.Rollback(ctx) }()
		if _, err := docLockTx.Exec(ctx, `UPDATE documents SET updated_at=clock_timestamp() WHERE id='document_human_a'`); err != nil {
			t.Fatal(err)
		}
		snapSendDone := make(chan error, 1)
		go func() {
			_, sendErr := sendService.Send(
				agentauth.WithTarget(ctx, "room", "room_document_a"),
				issued.AccessToken,
				agentsendmessage.Input{
					InboxID:      "room:room_document_a",
					InvocationID: "agent-invocation-sha256:" + strings.Repeat("c", 64),
					Atomic: &agentsendmessage.AtomicInput{
						Segments: []agentsendmessage.PreparedSegment{
							{Type: "document", DocumentID: "document_human_a", Content: "Shared draft"},
						},
					},
				},
			)
			snapSendDone <- sendErr
		}()
		waitForWaitingQueryInCurrentDB(t, ctx, pool, "FOR SHARE OF d")
		var pointID string
		if err := docLockTx.QueryRow(ctx, `SELECT record_document_history_point('document_human_a','manual')`).Scan(&pointID); err != nil {
			t.Fatalf("record_document_history_point under documents lock deadlocked against agentsendmessage.Send: %v", err)
		}
		if err := docLockTx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		select {
		case err := <-snapSendDone:
			if err != nil {
				t.Fatalf("agentsendmessage.Send after documents lock release failed: %v", err)
			}
		case <-time.After(25 * time.Second):
			t.Fatal("timed out waiting for agentsendmessage.Send after documents lock release")
		}

		// Deterministic PostgreSQL lock-order proof for acquireAssetUploadWithQueryOnce:
		// hold documents FOR SHARE (like Duplicate), let real UploadAsset block on
		// WITH locked_doc AS MATERIALIZED (... FOR NO KEY UPDATE OF document),
		// then acquire document_assets FOR SHARE inside the first tx. If UploadAsset
		// had locked document_assets FOR UPDATE before documents, PostgreSQL would
		// immediately abort with SQLSTATE 40P01.
		assetSvc := document.NewWithObjectStore(pool, objects)
		assetSvc.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})
		uploadContents := []byte("upload-lock-order-proof-bytes")
		uploadDigest := sha256.Sum256(uploadContents)
		plannedProof, err := assetSvc.PlanAsset(ctx, document.PlanAssetInput{
			AccountID: "account_document_a", DocumentID: "document_human_a",
			Filename: "lock-order.bin", MediaType: "application/octet-stream",
			SHA256: hex.EncodeToString(uploadDigest[:]), SizeBytes: int64(len(uploadContents)),
			IdempotencyKey: "upload-lock-order-1",
		})
		if err != nil {
			t.Fatal(err)
		}
		dupLockTx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = dupLockTx.Rollback(ctx) }()
		var lockedDocID string
		if err := dupLockTx.QueryRow(ctx, `SELECT id FROM documents WHERE id='document_human_a' FOR SHARE`).Scan(&lockedDocID); err != nil {
			t.Fatal(err)
		}
		uploadOrderDone := make(chan error, 1)
		go func() {
			_, upErr := assetSvc.UploadAsset(ctx, document.UploadAssetInput{
				AccountID: "account_document_a", AssetID: plannedProof.Asset.ID,
				Contents: bytes.NewReader(uploadContents),
			})
			uploadOrderDone <- upErr
		}()
		waitForWaitingQueryInCurrentDB(t, ctx, pool, "WITH locked_doc AS MATERIALIZED")
		var lockedAssetID string
		if err := dupLockTx.QueryRow(ctx, `SELECT id FROM document_assets WHERE id=$1 FOR SHARE`, plannedProof.Asset.ID).Scan(&lockedAssetID); err != nil {
			t.Fatalf("document_assets FOR SHARE under documents FOR SHARE deadlocked against UploadAsset: %v", err)
		}
		if err := dupLockTx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		select {
		case err := <-uploadOrderDone:
			if err != nil {
				t.Fatalf("UploadAsset after documents FOR SHARE release failed: %v", err)
			}
		case <-time.After(25 * time.Second):
			t.Fatal("timed out waiting for UploadAsset after documents FOR SHARE release")
		}
	})

	t.Run("recovers_when_revision_reference_lands_between_claim_and_confirm", func(t *testing.T) {
		ctx := t.Context()
		_, pool, rawObjects := newUnifiedDocumentSemanticMutationFixture(t)
		blockedObjects := &blockingHeadObjectStore{
			ObjectStore: rawObjects, started: make(chan struct{}), release: make(chan struct{}),
		}
		service := document.NewWithObjectStore(pool, blockedObjects)
		service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		asset := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", "race-post-claim.bin", "race-post-claim-1", []byte("race-post-claim-bytes"))
		ageDocumentAsset(t, ctx, pool, asset.ID)

		collector := document.NewAssetCollector(service, document.AssetCollectorOptions{
			UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond,
		})
		type sweepResult struct {
			worked bool
			err    error
		}
		done := make(chan sweepResult, 1)
		go func() {
			worked, runErr := collector.RunOne(ctx)
			done <- sweepResult{worked: worked, err: runErr}
		}()

		waitSignal(t, blockedObjects.started, "blocked Head")
		// While the asset is in 'deleting', the database trigger refuses new body
		// attachments. Confirm that if a retained revision references the asset
		// (for example from recovery/migration), confirmUnreferencedOrRecover
		// restores it to 'available' without deleting storage bytes.
		manifest := fmt.Sprintf(`[{"asset_id":%q,"sha256":%q,"size_bytes":%d}]`,
			asset.ID, unifiedDocumentDigest([]byte("race-post-claim-bytes")), len("race-post-claim-bytes"))
		if _, err := pool.Exec(ctx, `INSERT INTO document_revisions(
			id,tenant_id,document_id,persisted_seq,state_vector,full_state_fingerprint,
			state_status,state_bytes,state_bytes_sha256,asset_manifest,created_by_actor_id,
			history_trigger,history_contributor_ids,history_recorded_at
		) VALUES(
			'revision_post_claim','tenant_document_a','document_human_a',9,'\x09',repeat('9',64),
			'available','\x09',$1,$2::jsonb,'actor_human_a',
			'manual',ARRAY['actor_human_a'],clock_timestamp()
		)`, unifiedDocumentDigest([]byte{9}), manifest); err != nil {
			t.Fatal(err)
		}
		close(blockedObjects.release)

		select {
		case res := <-done:
			if res.err != nil || !res.worked {
				t.Fatalf("post-claim recovery worked=%t err=%v, want true/nil", res.worked, res.err)
			}
		case <-time.After(30 * time.Second):
			t.Fatal("timed out waiting for post-claim recovery")
		}
		if status := queryDocumentAssetStatus(t, ctx, pool, asset.ID); status != "available" {
			t.Fatalf("post-claim referenced asset status=%q, want available", status)
		}
		if _, err := rawObjects.Head(ctx, asset.ContentObjectID); err != nil {
			t.Fatalf("post-claim referenced asset object was deleted: %v", err)
		}
	})

	t.Run("concurrent_history_checkpoints_do_not_deadlock", func(t *testing.T) {
		ctx := t.Context()
		_, pool, objects := newUnifiedDocumentSemanticMutationFixture(t)
		service := document.NewWithObjectStore(pool, objects)
		service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		asset := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", "ckpt-race.bin", "ckpt-race-1", []byte("ckpt-race-bytes"))
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 1, []string{asset.ID}, []byte{81, 82})

		const workers = 8
		start := make(chan struct{})
		errs := make(chan error, workers)
		ids := make(chan string, workers)
		for range workers {
			go func() {
				<-start
				cp, err := service.CreateHistoryCheckpoint(ctx, document.CreateHistoryCheckpointInput{
					AccountID: "account_document_a", DocumentID: "document_human_a",
				})
				errs <- err
				ids <- cp.ID
			}()
		}
		close(start)

		var firstID string
		for range workers {
			select {
			case err := <-errs:
				if err != nil {
					t.Fatalf("concurrent CreateHistoryCheckpoint failed: %v", err)
				}
			case <-time.After(30 * time.Second):
				t.Fatal("timed out waiting for concurrent CreateHistoryCheckpoint")
			}
			id := <-ids
			if firstID == "" {
				firstID = id
			} else if id != firstID {
				t.Fatalf("concurrent checkpoints produced different IDs: %q vs %q", id, firstID)
			}
		}
	})

	t.Run("concurrent_replace_markdown_with_title_and_duplicate_or_agent_snapshot_do_not_deadlock", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
		defer cancel()
		_, pool, objects := newUnifiedDocumentSemanticMutationFixture(t)
		var nextSeq atomic.Int32
		nextSeq.Store(1)
		var pauseMu sync.Mutex
		var afterApplyStarted chan struct{}
		var afterApplyRelease chan struct{}
		baseApply := applyToBody(pool, func(input document.ApplyRequest, _ []byte) ([]byte, []byte, []string, []string, string, error) {
			return input.Restore.TargetStateBytes, []byte{2}, nil, nil, "", nil
		})
		runtime := documentRuntimeStub{
			importer: func(_ context.Context, _ document.ImportRequest) (document.ImportedState, error) {
				state := []byte{90, byte(nextSeq.Add(1))}
				return document.ImportedState{
					StateBytes:           state,
					StateBytesSHA256:     unifiedDocumentDigest(state),
					StateVector:          []byte{1},
					FullStateFingerprint: unifiedDocumentDigest(state),
					StateHashVersion:     1,
					CompleteAssetIDs:     []string{},
					CompleteThreadIDs:    []string{},
				}, nil
			},
			apply: func(ctx context.Context, input document.ApplyRequest) (document.ApplyResult, error) {
				res, err := baseApply(ctx, input)
				if err != nil {
					return res, err
				}
				pauseMu.Lock()
				started, release := afterApplyStarted, afterApplyRelease
				afterApplyStarted, afterApplyRelease = nil, nil
				pauseMu.Unlock()
				if started != nil {
					close(started)
					select {
					case <-ctx.Done():
						return document.ApplyResult{}, ctx.Err()
					case <-release:
					}
				}
				return res, nil
			},
		}
		service := document.NewWithRuntime(pool, runtime, objects)

		// Deterministic lock-order proof #1 (agentsendmessage vs ReplaceMarkdown):
		// Pause ReplaceMarkdown right after runtime.Apply commits the body save,
		// start a snapshot tx holding documents FOR SHARE + document_bodies FOR SHARE
		// (matching agentsendmessage/atomic.go), then resume ReplaceMarkdown.
		// ReplaceMarkdown must wait on documents (canonical documents -> document_bodies
		// order), so snapTx can still validate documents FOR SHARE without 40P01 deadlock.
		started1, release1 := make(chan struct{}), make(chan struct{})
		pauseMu.Lock()
		afterApplyStarted, afterApplyRelease = started1, release1
		pauseMu.Unlock()
		replaceDone := make(chan error, 1)
		renamed := "Renamed under snapshot lock"
		go func() {
			_, replaceErr := service.ReplaceMarkdown(ctx, document.ReplaceMarkdownInput{
				AccountID:  "account_document_a",
				DocumentID: "document_human_a",
				Title:      &renamed,
				Markdown:   "# Renamed under snapshot lock\n\nBody",
			})
			replaceDone <- replaceErr
		}()
		waitSignal(t, started1, "ReplaceMarkdown after runtime.Apply #1")

		snapTx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = snapTx.Rollback(ctx) }()
		var snapRev string
		if err := snapTx.QueryRow(ctx, `WITH locked AS MATERIALIZED (
			SELECT d.id FROM documents d
			WHERE d.id='document_human_a' AND d.tenant_id='tenant_document_a'
			  AND d.status='active'
			FOR SHARE OF d
		)
		SELECT coalesce(snapshot_document_body(locked.id),'')
		FROM locked`).Scan(&snapRev); err != nil {
			t.Fatalf("snapshot_document_body with materialized FOR SHARE OF d: %v", err)
		}
		close(release1)
		waitForWaitingQueryInCurrentDB(t, ctx, pool, "UPDATE documents SET updated_at")
		var docCheck string
		if err := snapTx.QueryRow(ctx, `SELECT id FROM documents WHERE id='document_human_a' FOR SHARE`).Scan(&docCheck); err != nil {
			t.Fatalf("follow-up FOR SHARE on documents deadlocked or failed: %v", err)
		}
		if err := snapTx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		select {
		case err := <-replaceDone:
			if err != nil {
				t.Fatalf("ReplaceMarkdown after snapshot lock release failed: %v", err)
			}
		case <-time.After(30 * time.Second):
			t.Fatal("timed out waiting for ReplaceMarkdown after snapshot lock release")
		}

		// Deterministic lock-order proof #2 (comment-thread reconciliation vs
		// title-changing ReplaceMarkdown): pause ReplaceMarkdown after runtime.Apply,
		// have a concurrent editor tx hold document_bodies FOR NO KEY UPDATE, resume
		// ReplaceMarkdown so it takes documents FOR NO KEY UPDATE and then blocks on
		// record_document_history_point's document_bodies lock (before setDocumentTitleTx),
		// and verify the editor tx can take lock_document_event_scopes + insert into
		// document_events (FK FOR KEY SHARE on documents) without a 40P01 deadlock.
		started2, release2 := make(chan struct{}), make(chan struct{})
		pauseMu.Lock()
		afterApplyStarted, afterApplyRelease = started2, release2
		pauseMu.Unlock()
		titleDone := make(chan error, 1)
		renamedAgain := "Renamed under body lock"
		go func() {
			_, replaceErr := service.ReplaceMarkdown(ctx, document.ReplaceMarkdownInput{
				AccountID:  "account_document_a",
				DocumentID: "document_human_a",
				Title:      &renamedAgain,
				Markdown:   "# Renamed under body lock\n\nBody",
			})
			titleDone <- replaceErr
		}()
		waitSignal(t, started2, "ReplaceMarkdown after runtime.Apply #2")

		bodyTx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = bodyTx.Rollback(ctx) }()
		if _, err := bodyTx.Exec(ctx, `SELECT document_id FROM document_bodies WHERE document_id='document_human_a' FOR NO KEY UPDATE`); err != nil {
			t.Fatal(err)
		}
		close(release2)
		waitForWaitingQueryInCurrentDB(t, ctx, pool, "record_document_history_point")
		if _, err := bodyTx.Exec(ctx, `SELECT lock_document_event_scopes(ARRAY['document_human_a'])`); err != nil {
			t.Fatalf("lock_document_event_scopes after body lock deadlocked or failed: %v", err)
		}
		if _, err := bodyTx.Exec(ctx, `INSERT INTO document_events(
			id,tenant_id,document_id,event_type,actor_id,resource_kind,resource_id,projection_version
		) VALUES('document_event_lock_order_proof','tenant_document_a','document_human_a',
			'document.comment_updated','actor_human_a','comment_thread','thread_proof',1)`); err != nil {
			t.Fatalf("document_events insert under body lock deadlocked or failed: %v", err)
		}
		// Also verify mixed-version old-Runtime continuous save (body lock ->
		// record_document_history_point without locking documents) completes
		// without deadlocking against ReplaceMarkdown (documents -> body).
		var pointID string
		if err := bodyTx.QueryRow(ctx, `SELECT record_document_history_point('document_human_a','idle')`).Scan(&pointID); err != nil {
			t.Fatalf("record_document_history_point under body lock deadlocked or failed: %v", err)
		}
		if err := bodyTx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		select {
		case err := <-titleDone:
			if err != nil {
				t.Fatalf("ReplaceMarkdown with title after body lock release failed: %v", err)
			}
		case <-time.After(30 * time.Second):
			t.Fatal("timed out waiting for ReplaceMarkdown with title after body lock release")
		}

		// Concurrent ReplaceMarkdown + Duplicate across rounds with Title changes
		// must succeed without returning 40001/40P01.
		const rounds = 6
		for round := range rounds {
			start := make(chan struct{})
			errCh := make(chan error, 2)
			title := fmt.Sprintf("Updated Title %d", round)
			go func() {
				<-start
				_, err := service.ReplaceMarkdown(ctx, document.ReplaceMarkdownInput{
					AccountID:  "account_document_a",
					DocumentID: "document_human_a",
					Title:      &title,
					Markdown:   fmt.Sprintf("# %s\n\nBody round %d", title, round),
				})
				errCh <- err
			}()
			go func() {
				<-start
				dup, err := service.Duplicate(ctx, document.DuplicateDocumentInput{
					AccountID:  "account_document_a",
					DocumentID: "document_human_a",
				})
				if err == nil && dup.Document.ID == "" {
					err = errors.New("Duplicate returned empty document ID")
				}
				errCh <- err
			}()
			close(start)
			for range 2 {
				select {
				case err := <-errCh:
					if err != nil {
						t.Fatalf("round %d concurrent ReplaceMarkdown/Duplicate failed: %v", round, err)
					}
				case <-time.After(30 * time.Second):
					t.Fatalf("round %d timed out waiting for ReplaceMarkdown/Duplicate", round)
				}
			}
		}
	})

	t.Run("duplicated_asset_has_available_at_and_is_collectible_after_release", func(t *testing.T) {
		ctx := t.Context()
		_, pool, objects := newUnifiedDocumentSemanticMutationFixture(t)
		runtime := documentRuntimeStub{
			importer: func(_ context.Context, input document.ImportRequest) (document.ImportedState, error) {
				targetIDs := make([]string, len(input.AssetMappings))
				for i, m := range input.AssetMappings {
					targetIDs[i] = m.TargetAssetID
				}
				slices.Sort(targetIDs)
				state := []byte{101, 102, 103}
				return document.ImportedState{
					StateBytes:           state,
					StateBytesSHA256:     unifiedDocumentDigest(state),
					StateVector:          []byte{1},
					FullStateFingerprint: unifiedDocumentDigest(state),
					StateHashVersion:     1,
					CompleteAssetIDs:     targetIDs,
					CompleteThreadIDs:    []string{},
				}, nil
			},
		}
		service := document.NewWithRuntime(pool, runtime, objects)
		service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		srcAsset := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", "dup-src.bin", "dup-src-1", []byte("dup-src-bytes"))
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 1, []string{srcAsset.ID}, []byte{11, 12})

		dup, err := service.Duplicate(ctx, document.DuplicateDocumentInput{
			AccountID:  "account_document_a",
			DocumentID: "document_human_a",
		})
		if err != nil {
			t.Fatalf("Duplicate with asset failed: %v", err)
		}
		var dupAssetID, dupObjectID string
		var availableAt *time.Time
		if err := pool.QueryRow(ctx, `SELECT id,content_object_id,available_at
			FROM document_assets WHERE document_id=$1`, dup.Document.ID).Scan(&dupAssetID, &dupObjectID, &availableAt); err != nil {
			t.Fatalf("query duplicated asset: %v", err)
		}
		if availableAt == nil {
			t.Fatal("duplicated asset available_at is NULL, want non-NULL")
		}
		saveBodyAssetRefs(t, ctx, pool, dup.Document.ID, 0, []string{}, []byte{13, 14})
		if _, err := service.CreateHistoryCheckpoint(ctx, document.CreateHistoryCheckpointInput{
			AccountID: "account_document_a", DocumentID: dup.Document.ID,
		}); err != nil {
			t.Fatalf("CreateHistoryCheckpoint on duplicate: %v", err)
		}
		retention := document.NewRetentionCollector(pool)
		for {
			more, runErr := retention.RunOnce(ctx)
			if runErr != nil {
				t.Fatalf("RetentionCollector.RunOnce: %v", runErr)
			}
			if !more {
				break
			}
		}
		ageDocumentAsset(t, ctx, pool, dupAssetID)
		collector := document.NewAssetCollector(service, document.AssetCollectorOptions{
			UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond,
		})
		if worked, err := collector.RunOne(ctx); err != nil || !worked {
			t.Fatalf("collector failed to collect released duplicated asset: worked=%t err=%v", worked, err)
		}
		if status := queryDocumentAssetStatus(t, ctx, pool, dupAssetID); status != "deleted" {
			t.Fatalf("duplicated asset status=%q, want deleted", status)
		}
		if _, err := objects.Head(ctx, dupObjectID); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("duplicated asset object still present: %v", err)
		}
	})

	t.Run("run_sweep_continues_past_persistently_failing_asset_and_cleans_missing_staging_files", func(t *testing.T) {
		ctx := t.Context()
		_, pool, rawObjects := newUnifiedDocumentSemanticMutationFixture(t)
		failingStore := &selectiveFailHeadObjectStore{
			ObjectStore: rawObjects,
			failKeys:    map[string]error{},
		}
		service := document.NewWithObjectStore(pool, failingStore)
		service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		badAsset := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", "bad.bin", "bad-starve-1", []byte("bad-asset-bytes"))
		time.Sleep(5 * time.Millisecond)
		goodAsset := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", "good.bin", "good-starve-1", []byte("good-asset-bytes"))
		ageDocumentAsset(t, ctx, pool, badAsset.ID)
		ageDocumentAsset(t, ctx, pool, goodAsset.ID)
		failingStore.failKeys[badAsset.ContentObjectID] = errors.New("persistent storage head failure")

		if err := rawObjects.Delete(ctx, goodAsset.ContentObjectID); err != nil {
			t.Fatal(err)
		}
		collector := document.NewAssetCollector(service, document.AssetCollectorOptions{
			UploadStagingRetention: time.Hour, AssetGCGrace: time.Millisecond,
			RetryCooldown: time.Minute,
		})
		sweepErr := collector.RunSweep(ctx)
		if sweepErr == nil {
			t.Fatal("RunSweep err=nil, want error reported for badAsset")
		}
		if status := queryDocumentAssetStatus(t, ctx, pool, goodAsset.ID); status != "deleted" {
			t.Fatalf("goodAsset starved behind badAsset: status=%q, want deleted", status)
		}
		if !failingStore.deletedKeys[goodAsset.ContentObjectID] {
			t.Fatalf("collector did not invoke Delete for missing object %s to clean up staging files", goodAsset.ContentObjectID)
		}
		if status := queryDocumentAssetStatus(t, ctx, pool, badAsset.ID); status != "available" {
			t.Fatalf("badAsset status=%q, want available with cooldown", status)
		}
	})

	t.Run("failed_upload_cleanup_holds_lease_during_object_delete", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		_, pool, rawObjects := newUnifiedDocumentSemanticMutationFixture(t)
		blockingDelete := &blockingDeleteObjectStore{
			ObjectStore: rawObjects,
			started:     make(chan struct{}),
			release:     make(chan struct{}),
		}
		service := document.NewWithObjectStore(pool, blockingDelete)
		service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		contents := []byte("failed-upload-lease-cleanup")
		digest := sha256.Sum256(contents)
		planned, err := service.PlanAsset(ctx, document.PlanAssetInput{
			AccountID: "account_document_a", DocumentID: "document_human_a",
			Filename: "lease-cleanup.bin", MediaType: "application/octet-stream",
			SHA256: hex.EncodeToString(digest[:]), SizeBytes: int64(len(contents)),
			IdempotencyKey: "lease-cleanup-1",
		})
		if err != nil {
			t.Fatal(err)
		}

		reader, writer := io.Pipe()
		t.Cleanup(func() { _ = writer.CloseWithError(context.Canceled) })
		firstDone := make(chan error, 1)
		go func() {
			_, uploadErr := service.UploadAsset(ctx, document.UploadAssetInput{
				AccountID: "account_document_a", AssetID: planned.Asset.ID,
				Contents: reader,
			})
			firstDone <- uploadErr
		}()
		writeBounded := func(p []byte) {
			t.Helper()
			done := make(chan error, 1)
			go func() {
				_, wErr := writer.Write(p)
				done <- wErr
			}()
			select {
			case wErr := <-done:
				if wErr != nil {
					t.Fatal(wErr)
				}
			case <-ctx.Done():
				t.Fatalf("pipe write timed out: %v", ctx.Err())
			}
		}
		writeBounded(contents[:1])
		leaseDeadline := time.Now().Add(20 * time.Second)
		for {
			var leased bool
			if err := pool.QueryRow(ctx, `SELECT upload_attempt_id IS NOT NULL FROM document_assets WHERE id=$1`, planned.Asset.ID).Scan(&leased); err != nil {
				t.Fatal(err)
			}
			if leased {
				break
			}
			if time.Now().After(leaseDeadline) {
				t.Fatal("timed out waiting for upload lease")
			}
			time.Sleep(10 * time.Millisecond)
		}
		// Expire the lease far in the past so finalizeAssetUpload returns
		// ErrAssetUnavailable and enters cleanupFailedAssetUpload while the
		// lease timestamp itself is already expired.
		if _, err := pool.Exec(ctx, `UPDATE document_assets
			SET upload_lease_expires_at=clock_timestamp()-interval '1 hour'
			WHERE id=$1`, planned.Asset.ID); err != nil {
			t.Fatal(err)
		}
		writeBounded(contents[1:])
		if err := writer.Close(); err != nil {
			t.Fatal(err)
		}

		// Pause inside DeleteDetached; cleanupFailedAssetUpload holds FOR UPDATE
		// on document_assets across the physical deletion, so a concurrent retry
		// cannot steal the expired lease or publish before DeleteDetached finishes.
		waitSignal(t, blockingDelete.started, "cleanupFailedAssetUpload Delete")
		retryService := document.NewWithObjectStore(pool, rawObjects)
		retryService.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})
		retryDone := make(chan error, 1)
		go func() {
			_, retryErr := retryService.UploadAsset(ctx, document.UploadAssetInput{
				AccountID: "account_document_a", AssetID: planned.Asset.ID,
				Contents: bytes.NewReader(contents),
			})
			retryDone <- retryErr
		}()
		waitForWaitingQueryInCurrentDB(t, ctx, pool, "WITH locked_doc AS MATERIALIZED")

		select {
		case err := <-retryDone:
			t.Fatalf("concurrent upload retry completed before cleanup released row lock: err=%v", err)
		default:
		}

		close(blockingDelete.release)
		select {
		case err := <-firstDone:
			if !errors.Is(err, document.ErrAssetUnavailable) {
				t.Fatalf("first upload err=%v, want ErrAssetUnavailable", err)
			}
		case <-time.After(20 * time.Second):
			t.Fatal("timed out waiting for first upload cleanup")
		}
		select {
		case err := <-retryDone:
			if err != nil {
				t.Fatalf("concurrent retry after cleanup failed: %v", err)
			}
		case <-time.After(20 * time.Second):
			t.Fatal("timed out waiting for concurrent retry after cleanup")
		}

		if status := queryDocumentAssetStatus(t, ctx, pool, planned.Asset.ID); status != "available" {
			t.Fatalf("retried asset status=%q, want available", status)
		}
		var objectID string
		if err := pool.QueryRow(ctx, `SELECT content_object_id FROM document_assets WHERE id=$1`, planned.Asset.ID).Scan(&objectID); err != nil {
			t.Fatal(err)
		}
		if _, err := rawObjects.Head(ctx, objectID); err != nil {
			t.Fatalf("retried asset object missing: %v", err)
		}
	})

	t.Run("agent_creation_approval_locks_do_not_deadlock_with_comment_thread_reconcile", func(t *testing.T) {
		ctx := t.Context()
		db, pool, _ := newUnifiedDocumentSemanticMutationFixture(t)
		insertUnifiedDocumentRoomSemanticMutationBinding(t, ctx, db)

		if _, err := pool.Exec(ctx, `
			INSERT INTO documents(
				id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status
			) VALUES
				('document_human_b','tenant_document_a','Native B','blocknote','actor_human_a','human','actor_human_a','human','active'),
				('document_file_a','tenant_document_a','File A','markdown','actor_human_a','human','actor_human_a','human','active');
			INSERT INTO document_bodies(document_id,seq,state,state_vector,asset_ids,thread_ids,last_editor_ids)
			VALUES('document_human_b',0,'\x01','\x01','{}','{}',ARRAY['actor_human_a']);
			INSERT INTO document_versions(
				id,tenant_id,document_id,version_number,filename,representation_format,media_type,
				size_bytes,sha256,content_object_id,source,created_by_actor_id
			) VALUES(
				'version_file_a','tenant_document_a','document_file_a',1,'a.md','markdown','text/markdown',
				1,repeat('0',64),'obj_file_a','ordinary_upload','actor_human_a'
			);
			UPDATE documents SET current_version_id='version_file_a' WHERE id='document_file_a';
			INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,role,status)
			VALUES
				('binding_room_native_b','tenant_document_a','document_human_b','room','room_document_a','editor','active'),
				('binding_room_file_a','tenant_document_a','document_file_a','room','room_document_a','editor','active');
		`); err != nil {
			t.Fatalf("seed multi-artifact approval fixture: %v", err)
		}

		// Simulate reconcile_document_body_comment_threads holding
		// document_bodies('document_human_b') FOR NO KEY UPDATE before taking
		// rooms('room_document_a') FOR NO KEY UPDATE.
		reconcileTx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = reconcileTx.Rollback(ctx) }()
		if _, err := reconcileTx.Exec(ctx, `SELECT document_id FROM document_bodies
			WHERE document_id='document_human_b' FOR NO KEY UPDATE`); err != nil {
			t.Fatal(err)
		}

		// Run LockAgentRoomCreationFileArtifactHeads followed by
		// LockAgentRoomCreationNativeArtifactHeads with unsorted artifact IDs.
		// File heads and native row 1 ('document_human_a') both acquire
		// FOR KEY SHARE OF room before row 2 ('document_human_b') waits on
		// document_bodies FOR SHARE.
		approvalDone := make(chan error, 1)
		go func() {
			approvalTx, txErr := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
			if txErr != nil {
				approvalDone <- txErr
				return
			}
			defer func() { _ = approvalTx.Rollback(ctx) }()
			queries := store.New(approvalTx)
			if _, lockErr := queries.LockActiveRoomForMutation(ctx, "room_document_a"); lockErr != nil {
				approvalDone <- lockErr
				return
			}
			docIDs := []string{"document_file_a", "document_human_b", "document_human_a"}
			versions, fileErr := queries.LockAgentRoomCreationFileArtifactHeads(ctx, store.LockAgentRoomCreationFileArtifactHeadsParams{
				RoomID: "room_document_a", DocumentIds: docIDs, TenantID: "tenant_document_a",
			})
			if fileErr != nil {
				approvalDone <- fileErr
				return
			}
			if len(versions) != 1 || versions[0].DocumentID != "document_file_a" {
				approvalDone <- fmt.Errorf("unexpected file versions: %+v", versions)
				return
			}
			revisions, nativeErr := queries.LockAgentRoomCreationNativeArtifactHeads(ctx, store.LockAgentRoomCreationNativeArtifactHeadsParams{
				RoomID: "room_document_a", DocumentIds: docIDs, TenantID: "tenant_document_a",
			})
			if nativeErr != nil {
				approvalDone <- nativeErr
				return
			}
			if len(revisions) != 2 || revisions[0].DocumentID != "document_human_a" || revisions[1].DocumentID != "document_human_b" {
				approvalDone <- fmt.Errorf("unexpected native revisions: %+v", revisions)
				return
			}
			approvalDone <- approvalTx.Commit(ctx)
		}()

		waitForWaitingQueryInCurrentDB(t, ctx, pool, "LockAgentRoomCreationNativeArtifactHeads")

		// Taking rooms FOR NO KEY UPDATE must succeed immediately without
		// deadlocking against FOR KEY SHARE OF room held by approvalTx.
		if _, err := reconcileTx.Exec(ctx, `SELECT id FROM rooms
			WHERE id='room_document_a' FOR NO KEY UPDATE`); err != nil {
			t.Fatalf("rooms FOR NO KEY UPDATE deadlocked or failed against approval locks: %v", err)
		}
		if err := reconcileTx.Commit(ctx); err != nil {
			t.Fatal(err)
		}

		select {
		case err := <-approvalDone:
			if err != nil {
				t.Fatalf("agent creation approval locks failed: %v", err)
			}
		case <-time.After(30 * time.Second):
			t.Fatal("timed out waiting for agent creation approval locks")
		}
	})
}

func TestUnifiedDocumentHistoryRestoreRejectsUnavailableRevisionsAndAssets(t *testing.T) {
	allowParallelIntegrationTest(t)

	t.Run("deleted_and_quarantined_assets", func(t *testing.T) {
		for _, badStatus := range []string{"deleted", "quarantined", "gc_pending"} {
			t.Run(badStatus, func(t *testing.T) {
				ctx := t.Context()
				_, pool, objects := newUnifiedDocumentSemanticMutationFixture(t)
				runtimeCalls := 0
				service := document.NewWithRuntime(pool, documentRuntimeStub{apply: applyToBody(pool, func(
					input document.ApplyRequest, _ []byte,
				) ([]byte, []byte, []string, []string, string, error) {
					runtimeCalls++
					return input.Restore.TargetStateBytes, []byte{9}, []string{"unexpected-asset"}, nil, "", nil
				})}, objects)
				service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

				asset := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", badStatus+".bin", "restore-bad-"+badStatus, []byte("restore-"+badStatus))
				saveBodyAssetRefs(t, ctx, pool, "document_human_a", 1, []string{asset.ID}, []byte{51, 52})
				checkpoint, err := service.CreateHistoryCheckpoint(ctx, document.CreateHistoryCheckpointInput{
					AccountID: "account_document_a", DocumentID: "document_human_a",
				})
				if err != nil {
					t.Fatal(err)
				}
				saveBodyAssetRefs(t, ctx, pool, "document_human_a", 2, []string{}, []byte{53, 54})

				switch badStatus {
				case "deleted":
					// Transition through gc_pending -> deleted to simulate an
					// asset deleted before migration 00931 while respecting
					// guard_document_asset_gc_deletion.
					_, err = pool.Exec(ctx, `UPDATE document_assets SET status='gc_pending' WHERE id=$1`, asset.ID)
					if err == nil {
						_, err = pool.Exec(ctx, `UPDATE document_assets
							SET status='deleted',deleted_at=clock_timestamp(),deletion_result='confirmed_absent'
							WHERE id=$1`, asset.ID)
					}
				case "quarantined":
					_, err = pool.Exec(ctx, `UPDATE document_assets
						SET status='quarantined',quarantined_at=clock_timestamp(),failure_code='hash_mismatch'
						WHERE id=$1`, asset.ID)
				default:
					_, err = pool.Exec(ctx, `UPDATE document_assets SET status='gc_pending' WHERE id=$1`, asset.ID)
				}
				if err != nil {
					t.Fatal(err)
				}

				_, err = service.RestoreHistoryEntry(ctx, document.RestoreHistoryEntryInput{
					AccountID: "account_document_a", DocumentID: "document_human_a",
					HistoryEntryID: checkpoint.ID,
				})
				if !errors.Is(err, document.ErrRevisionUnavailable) {
					t.Fatalf("RestoreHistoryEntry with %s asset err=%v, want ErrRevisionUnavailable", badStatus, err)
				}
				if runtimeCalls != 0 {
					t.Fatalf("runtime.Apply called %d times on unavailable asset, want 0", runtimeCalls)
				}
				var seq int64
				var liveAssets []string
				if err := pool.QueryRow(ctx, `SELECT seq,asset_ids FROM document_bodies WHERE document_id='document_human_a'`).Scan(&seq, &liveAssets); err != nil {
					t.Fatal(err)
				}
				if seq != 3 || len(liveAssets) != 0 {
					t.Fatalf("live body mutated after rejected restore: seq=%d assets=%v", seq, liveAssets)
				}
			})
		}
	})

	t.Run("available_db_row_with_missing_or_corrupted_storage_object", func(t *testing.T) {
		for _, mode := range []string{"missing_object", "corrupted_object"} {
			t.Run(mode, func(t *testing.T) {
				ctx := t.Context()
				_, pool, objects := newUnifiedDocumentSemanticMutationFixture(t)
				runtimeCalls := 0
				service := document.NewWithRuntime(pool, documentRuntimeStub{apply: applyToBody(pool, func(
					input document.ApplyRequest, _ []byte,
				) ([]byte, []byte, []string, []string, string, error) {
					runtimeCalls++
					return input.Restore.TargetStateBytes, []byte{9}, []string{"unexpected-asset"}, nil, "", nil
				})}, objects)
				service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

				asset := uploadAvailableDocumentAsset(t, ctx, pool, service, "document_human_a", mode+".bin", "restore-storage-"+mode, []byte("valid-object-bytes"))
				saveBodyAssetRefs(t, ctx, pool, "document_human_a", 1, []string{asset.ID}, []byte{61, 62})
				checkpoint, err := service.CreateHistoryCheckpoint(ctx, document.CreateHistoryCheckpointInput{
					AccountID: "account_document_a", DocumentID: "document_human_a",
				})
				if err != nil {
					t.Fatal(err)
				}
				saveBodyAssetRefs(t, ctx, pool, "document_human_a", 2, []string{}, []byte{63, 64})

				if err := objects.Delete(ctx, asset.ContentObjectID); err != nil {
					t.Fatal(err)
				}
				if mode == "corrupted_object" {
					corrupt := []byte("corrupted-bytes!!")
					if _, _, err := objects.PutIfAbsent(ctx, asset.ContentObjectID, bytes.NewReader(corrupt), int64(len(corrupt)), sha256.Sum256(corrupt)); err != nil {
						t.Fatal(err)
					}
				}

				_, err = service.RestoreHistoryEntry(ctx, document.RestoreHistoryEntryInput{
					AccountID: "account_document_a", DocumentID: "document_human_a",
					HistoryEntryID: checkpoint.ID,
				})
				if !errors.Is(err, document.ErrRevisionUnavailable) {
					t.Fatalf("RestoreHistoryEntry(%s) err=%v, want ErrRevisionUnavailable", mode, err)
				}
				if runtimeCalls != 0 {
					t.Fatalf("runtime.Apply called %d times for %s, want 0", runtimeCalls, mode)
				}
			})
		}
	})

	t.Run("transient_object_store_failure_returns_object_store_unavailable", func(t *testing.T) {
		ctx := t.Context()
		_, pool, rawObjects := newUnifiedDocumentSemanticMutationFixture(t)
		setupService := document.NewWithObjectStore(pool, rawObjects)
		setupService.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		asset := uploadAvailableDocumentAsset(t, ctx, pool, setupService, "document_human_a", "transient.bin", "restore-transient-1", []byte("transient-object-bytes"))
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 1, []string{asset.ID}, []byte{71, 72})
		checkpoint, err := setupService.CreateHistoryCheckpoint(ctx, document.CreateHistoryCheckpointInput{
			AccountID: "account_document_a", DocumentID: "document_human_a",
		})
		if err != nil {
			t.Fatal(err)
		}
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 2, []string{}, []byte{73, 74})

		for _, tc := range []struct {
			name    string
			objects artifactstore.ObjectStore
		}{
			{
				name: "head_io_error",
				objects: &failingHeadObjectStore{
					ObjectStore: rawObjects,
					headErr:     errors.New("temporary storage I/O error"),
				},
			},
			{
				name: "head_storage_deadline_exceeded",
				objects: &failingHeadObjectStore{
					ObjectStore: rawObjects,
					headErr:     context.DeadlineExceeded,
				},
			},
			{
				name:    "nil_object_store",
				objects: nil,
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				runtimeCalls := 0
				service := document.NewWithRuntime(pool, documentRuntimeStub{apply: applyToBody(pool, func(
					input document.ApplyRequest, _ []byte,
				) ([]byte, []byte, []string, []string, string, error) {
					runtimeCalls++
					return input.Restore.TargetStateBytes, []byte{9}, []string{"unexpected-asset"}, nil, "", nil
				})}, tc.objects)

				_, err := service.RestoreHistoryEntry(ctx, document.RestoreHistoryEntryInput{
					AccountID: "account_document_a", DocumentID: "document_human_a",
					HistoryEntryID: checkpoint.ID,
				})
				if !errors.Is(err, document.ErrObjectStoreUnavailable) {
					t.Fatalf("RestoreHistoryEntry(%s) err=%v, want ErrObjectStoreUnavailable", tc.name, err)
				}
				if errors.Is(err, document.ErrRevisionUnavailable) {
					t.Fatalf("RestoreHistoryEntry(%s) err=%v must not match ErrRevisionUnavailable", tc.name, err)
				}
				if runtimeCalls != 0 {
					t.Fatalf("runtime.Apply called %d times for %s, want 0", runtimeCalls, tc.name)
				}
			})
		}

		t.Run("parent_context_canceled_preserves_cancellation", func(t *testing.T) {
			reqCtx, cancel := context.WithCancel(ctx)
			defer cancel()
			service := document.NewWithRuntime(pool, documentRuntimeStub{}, &cancelingHeadObjectStore{
				ObjectStore: rawObjects,
				cancel:      cancel,
			})
			_, err := service.RestoreHistoryEntry(reqCtx, document.RestoreHistoryEntryInput{
				AccountID: "account_document_a", DocumentID: "document_human_a",
				HistoryEntryID: checkpoint.ID,
			})
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("RestoreHistoryEntry with canceled parent ctx err=%v, want context.Canceled", err)
			}
			if errors.Is(err, document.ErrObjectStoreUnavailable) {
				t.Fatalf("RestoreHistoryEntry with canceled parent ctx must not wrap ErrObjectStoreUnavailable: %v", err)
			}
		})
	})

	t.Run("checksum_mismatch_malformed_manifest_and_missing_state", func(t *testing.T) {
		ctx := t.Context()
		_, pool := newUnifiedDocumentHistoryRestoreFixture(t)
		validStateSHA := unifiedDocumentDigest([]byte{4})
		if _, err := pool.Exec(ctx, `
			INSERT INTO document_revisions(
				id,tenant_id,document_id,persisted_seq,state_vector,full_state_fingerprint,
				state_status,state_bytes,state_bytes_sha256,asset_manifest,created_by_actor_id,
				history_trigger,history_contributor_ids,history_recorded_at
			) VALUES
				('revision_bad_sha','tenant_document_a','document_human_a',2,'\x02',repeat('a',64),
				 'available','\x02',repeat('f',64),'[]'::jsonb,'actor_human_a',
				 'manual',ARRAY['actor_human_a'],clock_timestamp()),
				('revision_missing_state','tenant_document_a','document_human_a',3,'\x03',repeat('b',64),
				 'missing',NULL,NULL,'[]'::jsonb,'actor_human_a',
				 'manual',ARRAY['actor_human_a'],clock_timestamp()),
				('revision_bad_manifest','tenant_document_a','document_human_a',4,'\x04',repeat('c',64),
				 'available','\x04',$1,'[{"asset_id":""}]'::jsonb,'actor_human_a',
				 'manual',ARRAY['actor_human_a'],clock_timestamp())
		`, validStateSHA); err != nil {
			t.Fatal(err)
		}
		runtimeCalls := 0
		service := document.NewWithRuntime(pool, documentRuntimeStub{apply: restoreApply(pool, &runtimeCalls)}, nil)

		for _, revID := range []string{"revision_bad_sha", "revision_missing_state", "revision_bad_manifest"} {
			_, err := service.RestoreHistoryEntry(ctx, document.RestoreHistoryEntryInput{
				AccountID: "account_document_a", DocumentID: "document_human_a",
				HistoryEntryID: revID,
			})
			if !errors.Is(err, document.ErrRevisionUnavailable) {
				t.Fatalf("RestoreHistoryEntry(%s) err=%v, want ErrRevisionUnavailable", revID, err)
			}
		}
		if runtimeCalls != 0 {
			t.Fatalf("runtime.Apply called %d times on invalid revision, want 0", runtimeCalls)
		}
		var seq int64
		if err := pool.QueryRow(ctx, `SELECT seq FROM document_bodies WHERE document_id='document_human_a'`).Scan(&seq); err != nil {
			t.Fatal(err)
		}
		if seq != 1 {
			t.Fatalf("live body seq=%d after rejected restores, want 1", seq)
		}
	})

	t.Run("concurrent_body_edit_during_restore_verification_returns_version_conflict", func(t *testing.T) {
		ctx := t.Context()
		_, pool, rawObjects := newUnifiedDocumentSemanticMutationFixture(t)
		setupService := document.NewWithObjectStore(pool, rawObjects)
		setupService.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})

		asset := uploadAvailableDocumentAsset(t, ctx, pool, setupService, "document_human_a", "restore-cas.bin", "restore-cas-1", []byte("restore-cas-bytes"))
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 1, []string{asset.ID}, []byte{75, 76})
		checkpoint, err := setupService.CreateHistoryCheckpoint(ctx, document.CreateHistoryCheckpointInput{
			AccountID: "account_document_a", DocumentID: "document_human_a",
		})
		if err != nil {
			t.Fatal(err)
		}
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 2, []string{}, []byte{77, 78})

		// Advance the live body while restore is verifying the asset object in Head.
		blockedObjects := &blockingHeadObjectStore{
			ObjectStore: rawObjects,
			started:     make(chan struct{}),
			release:     make(chan struct{}),
		}
		service := document.NewWithRuntime(pool, documentRuntimeStub{apply: applyToBody(pool, func(
			input document.ApplyRequest, _ []byte,
		) ([]byte, []byte, []string, []string, string, error) {
			return input.Restore.TargetStateBytes, []byte{9}, []string{asset.ID}, nil, "", nil
		})}, blockedObjects)

		errCh := make(chan error, 1)
		go func() {
			_, restoreErr := service.RestoreHistoryEntry(ctx, document.RestoreHistoryEntryInput{
				AccountID: "account_document_a", DocumentID: "document_human_a",
				HistoryEntryID: checkpoint.ID,
			})
			errCh <- restoreErr
		}()

		waitSignal(t, blockedObjects.started, "restore Head verification")
		var idleInTx int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity
			WHERE datname=current_database() AND state='idle in transaction'`).Scan(&idleInTx); err != nil {
			t.Fatal(err)
		}
		if idleInTx != 0 {
			t.Fatalf("RestoreHistoryEntry held %d idle-in-transaction connection(s) across objects.Head, want 0", idleInTx)
		}
		saveBodyAssetRefs(t, ctx, pool, "document_human_a", 3, []string{}, []byte{79, 80})
		close(blockedObjects.release)

		select {
		case err := <-errCh:
			if !errors.Is(err, document.ErrVersionConflict) {
				t.Fatalf("RestoreHistoryEntry across concurrent edit err=%v, want ErrVersionConflict", err)
			}
		case <-time.After(30 * time.Second):
			t.Fatal("timed out waiting for RestoreHistoryEntry CAS conflict")
		}
		var seq int64
		if err := pool.QueryRow(ctx, `SELECT seq FROM document_bodies WHERE document_id='document_human_a'`).Scan(&seq); err != nil {
			t.Fatal(err)
		}
		if seq != 4 {
			t.Fatalf("live body seq=%d after conflicted restore, want 4", seq)
		}
	})

	t.Run("public_http_restore_maps_unavailable_revision_and_storage_errors", func(t *testing.T) {
		type httpErrorEnvelope struct {
			Error struct {
				Code      string `json:"code"`
				Message   string `json:"message"`
				RequestID string `json:"request_id"`
			} `json:"error"`
		}
		assertErrorCode := func(t *testing.T, body []byte, wantCode string) {
			t.Helper()
			var payload httpErrorEnvelope
			decode(t, body, &payload)
			if payload.Error.Code != wantCode || payload.Error.Message == "" || payload.Error.RequestID == "" {
				t.Fatalf("HTTP error envelope=%+v, want code=%q with message and request_id", payload.Error, wantCode)
			}
		}

		env, alice := newRoomDocumentRealtimeEnvWithRuntimeOptions(
			t, 0, time.Hour, time.Hour,
			roomDocumentRuntimeTestOptions{disableRoomDocumentWorkers: true},
		)
		unique := strings.ReplaceAll(time.Now().Format("150405.000000000"), ".", "")
		roomID := createPrivateRoom(t, env, alice, "Restore HTTP "+unique, "restore-http-room-"+unique)
		status, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/documents", map[string]any{}, "restore-http-doc-"+unique)
		if status != http.StatusCreated {
			t.Fatalf("create doc status=%d body=%s", status, body)
		}
		var doc roomDocumentResponse
		decode(t, body, &doc)
		asset := createAvailableRoomDocumentAsset(t, env, alice, doc.ID, unique, []byte("http-restore-asset"))
		cred := issueAssetInvariantCredential(t, env, alice, doc.ID)
		appendRoomDocumentAssetRefs(t, env, cred, doc.ID, 0, []string{asset.ID}, "attach-"+unique)

		status, _, body = env.request(alice, http.MethodPost, "/v0/documents/"+doc.ID+"/history/checkpoints", nil, "")
		if status != http.StatusOK {
			t.Fatalf("create checkpoint status=%d body=%s", status, body)
		}
		var checkpoint struct {
			ID string `json:"id"`
		}
		decode(t, body, &checkpoint)
		appendRoomDocumentAssetRefs(t, env, cred, doc.ID, 1, []string{}, "remove-"+unique)

		var objectID string
		if err := env.pool.QueryRow(t.Context(), `SELECT content_object_id FROM document_assets WHERE id=$1`, asset.ID).Scan(&objectID); err != nil {
			t.Fatal(err)
		}
		objectPath := filepath.Join(env.artifactRoot, objectID)
		if err := os.Remove(objectPath); err != nil {
			t.Fatal(err)
		}
		if err := os.Mkdir(objectPath, 0o755); err != nil {
			t.Fatal(err)
		}

		status, _, body = env.request(alice, http.MethodPost, "/v0/documents/"+doc.ID+"/history/"+checkpoint.ID+"/restore", nil, "")
		if status != http.StatusServiceUnavailable {
			t.Fatalf("HTTP restore transient storage error status=%d body=%s, want 503", status, body)
		}
		assertErrorCode(t, body, "DOCUMENT_OBJECT_STORE_UNAVAILABLE")

		if err := os.Remove(objectPath); err != nil {
			t.Fatal(err)
		}
		status, _, body = env.request(alice, http.MethodPost, "/v0/documents/"+doc.ID+"/history/"+checkpoint.ID+"/restore", nil, "")
		if status != http.StatusConflict {
			t.Fatalf("HTTP restore missing object status=%d body=%s, want 409", status, body)
		}
		assertErrorCode(t, body, "DOCUMENT_REVISION_UNAVAILABLE")

		// Transition through gc_pending -> deleted to simulate a pre-migration
		// deleted asset row while respecting guard_document_asset_gc_deletion.
		if _, err := env.pool.Exec(t.Context(), `UPDATE document_assets SET status='gc_pending' WHERE id=$1`, asset.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := env.pool.Exec(t.Context(), `UPDATE document_assets
			SET status='deleted',deleted_at=clock_timestamp(),deletion_result='confirmed_absent'
			WHERE id=$1`, asset.ID); err != nil {
			t.Fatal(err)
		}

		status, _, body = env.request(alice, http.MethodPost, "/v0/documents/"+doc.ID+"/history/"+checkpoint.ID+"/restore", nil, "")
		if status != http.StatusConflict {
			t.Fatalf("HTTP restore unavailable revision status=%d body=%s, want 409", status, body)
		}
		assertErrorCode(t, body, "DOCUMENT_REVISION_UNAVAILABLE")
	})
}
