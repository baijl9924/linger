package document

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"time"

	"github.com/jackc/pgx/v5"
)

// assetDeletingRecoveryGrace is how long an asset may stay in deleting (or a
// claimed gc_pending recovery lease) before a later sweep claims it again. A
// live sweep finishes or reverts its own claim well inside this window, so only
// a crashed sweep leaves a row this old.
const (
	assetDeletingRecoveryGrace       = 5 * time.Minute
	assetCollectorCandidateBatchSize = 32
	// DefaultAssetGCRetryCooldown defers a failing GC candidate so a single
	// persistently failing object cannot starve newer eligible assets.
	DefaultAssetGCRetryCooldown = 1 * time.Minute
)

// assetReferencedSQL reports whether the document_assets alias `asset` is still
// named by the live Document body or any retained Revision manifest.
const assetReferencedSQL = `(
	EXISTS (
		SELECT 1 FROM document_bodies body
		WHERE body.document_id=asset.document_id AND asset.id=ANY(body.asset_ids)
	)
	OR EXISTS (
		SELECT 1 FROM document_revisions revision
		WHERE revision.document_id=asset.document_id
		  AND revision.asset_manifest <> '[]'::jsonb
		  AND revision.asset_manifest @> jsonb_build_array(jsonb_build_object('asset_id',asset.id))
	)
)`

const assetImportPendingSQL = `EXISTS (
	SELECT 1 FROM documents importing
	WHERE importing.id=asset.document_id AND importing.tenant_id=asset.tenant_id
	  AND importing.native_import_status='pending'
)`

// assetEligibleWhereSQL matches document_assets alias `asset` rows eligible for
// deletion or recovery using $1=staging retention, $2=gc grace, and $3=deleting
// recovery grace in microseconds. Rows in gc_pending come from ambiguous delete
// failures or pre-migration referenced deleting rows and are resolved on the
// next sweep without exposing them as available. A failed collection sets
// gc_after to a short cooldown so a persistently failing candidate cannot
// starve newer collectible assets in the same sweep.
const assetEligibleWhereSQL = `(
	(asset.status IN ('planned','stored')
	 AND asset.created_at <= clock_timestamp()-$1::interval
	 AND (asset.upload_attempt_id IS NULL OR asset.upload_lease_expires_at<clock_timestamp())
	 AND (asset.gc_after IS NULL OR asset.gc_after <= clock_timestamp())
	 AND NOT ` + assetReferencedSQL + `)
	OR (asset.status='available'
	 AND coalesce(asset.available_at,asset.stored_at,asset.created_at) <= clock_timestamp()-$2::interval
	 AND (asset.gc_after IS NULL OR asset.gc_after <= clock_timestamp())
	 AND NOT ` + assetReferencedSQL + `)
	OR (asset.status='gc_pending'
	 AND (asset.gc_after IS NULL OR asset.gc_after <= clock_timestamp()))
	OR (asset.status='deleting'
	 AND asset.updated_at<=clock_timestamp()-($3::bigint*interval '1 microsecond'))
)
AND NOT ` + assetImportPendingSQL

const restoreAvailableAssetSQL = `UPDATE document_assets SET status='available',
	available_at=coalesce(available_at,stored_at,created_at),
	gc_after=NULL,deletion_identity=NULL,deletion_result=NULL,deleting_at=NULL,
	failure_code=NULL,failure_evidence_hash=NULL,updated_at=clock_timestamp()
	WHERE id=$1 AND status=$2 AND updated_at=$3`

const assetGCAdvisoryLockPrefix = "document_asset_gc:"

type AssetCollectorOptions struct {
	UploadStagingRetention time.Duration
	AssetGCGrace           time.Duration
	RetryCooldown          time.Duration
}

// AssetCollector deletes unreferenced Document assets. The status column is the
// claim: an unreferenced row is 'deleting' while one sweep owns it, a recovery
// claim or ambiguous object delete failure uses 'gc_pending', and a crashed
// sweep's claim is reclaimed after assetDeletingRecoveryGrace. Deleting a
// missing object is success.
type AssetCollector struct {
	documents *Service
	options   AssetCollectorOptions
}

type claimedAssetDeletion struct {
	ID, DocumentID, ObjectID, SHA256 string
	PriorStatus                      string
	ClaimStatus                      string
	CreatedAt                        time.Time
	ClaimedAt                        time.Time
	Recover                          bool
}

type assetCollectorCandidate struct {
	ID         string
	DocumentID string
	CreatedAt  time.Time
}

func NewAssetCollector(documents *Service, options AssetCollectorOptions) *AssetCollector {
	if options.UploadStagingRetention <= 0 {
		options.UploadStagingRetention = 24 * time.Hour
	}
	if options.AssetGCGrace <= 0 {
		options.AssetGCGrace = 24 * time.Hour
	}
	if options.RetryCooldown < 0 {
		options.RetryCooldown = 0
	}
	return &AssetCollector{documents: documents, options: options}
}

// RunOne claims one collectible asset and deletes its object. It reports false
// when no asset is collectible. A failure before object deletion reverts the
// claim to its prior status (or gc_pending for reclaimed deleting rows); an
// ambiguous object deletion failure marks the asset gc_pending so readers and
// restores cannot treat it as available until the next sweep verifies storage.
func (worker *AssetCollector) RunOne(ctx context.Context) (bool, error) {
	_, worked, err := worker.runNext(ctx, nil, "")
	return worked, err
}

func (worker *AssetCollector) runNext(
	ctx context.Context,
	cursorCreatedAt *time.Time,
	cursorID string,
) (claimedAssetDeletion, bool, error) {
	claim, found, err := worker.claimAfter(ctx, cursorCreatedAt, cursorID)
	if err != nil || !found {
		return claimedAssetDeletion{}, found, err
	}
	head, err := worker.documents.objects.Head(ctx, claim.ObjectID)
	if errors.Is(err, os.ErrNotExist) {
		if claim.Recover {
			// Bytes are already absent for a referenced gc_pending claim; mark
			// deleted atomically via tryFinishClaim without calling Delete or
			// exposing available.
			return claim, true, worker.finish(ctx, claim)
		}
		// Reconfirm ownership and unreferenced status before calling Delete so
		// a delayed negative Head cannot remove an object published or
		// recovered after a successor superseded this claim. Never revert a
		// confirmed-absent object back to available.
		shouldDelete, confirmErr := worker.confirmAbsentClaimForDelete(ctx, claim)
		if confirmErr != nil {
			if errors.Is(confirmErr, ErrAssetUnavailable) {
				return claim, true, confirmErr
			}
			return claim, true, worker.markDeleteRetry(ctx, claim, confirmErr)
		}
		if !shouldDelete {
			return claim, true, nil
		}
		// Invoke Delete even when the stable object is absent so any orphaned
		// .stable-upload-<key>-* staging files left by a crashed PutIfAbsent
		// are removed before marking the row deleted.
		if delErr := worker.documents.objects.Delete(ctx, claim.ObjectID); delErr != nil {
			return claim, true, worker.markDeleteRetry(ctx, claim, delErr)
		}
		return claim, true, worker.finish(ctx, claim)
	}
	if err != nil {
		return claim, true, worker.releaseWithCooldown(ctx, claim, err)
	}
	if hex.EncodeToString(head.SHA256[:]) != claim.SHA256 {
		return claim, true, worker.quarantine(ctx, claim, head.Size, hex.EncodeToString(head.SHA256[:]))
	}
	if claim.Recover {
		return claim, true, worker.restoreAvailable(ctx, claim)
	}
	shouldDelete, err := worker.confirmUnreferencedOrRecover(ctx, claim)
	if err != nil {
		if errors.Is(err, ErrAssetUnavailable) {
			return claim, true, err
		}
		return claim, true, worker.releaseWithCooldown(ctx, claim, err)
	}
	if !shouldDelete {
		return claim, true, nil
	}
	if err = worker.documents.objects.Delete(ctx, claim.ObjectID); err != nil {
		return claim, true, worker.markDeleteRetry(ctx, claim, err)
	}
	return claim, true, worker.finish(ctx, claim)
}

// RunSweep drains all currently eligible assets in one monotonic cursor pass,
// continuing past individual asset failures or contended rows so one failing
// or busy candidate cannot starve or loop over independent assets in the same
// periodic run.
func (worker *AssetCollector) RunSweep(ctx context.Context) error {
	effective := worker
	if worker.options.RetryCooldown <= 0 {
		copied := *worker
		copied.options.RetryCooldown = DefaultAssetGCRetryCooldown
		effective = &copied
	}
	var cursorCreatedAt *time.Time
	cursorID := ""
	var firstErr error
	for ctx.Err() == nil {
		claim, worked, err := effective.runNext(ctx, cursorCreatedAt, cursorID)
		if err != nil && firstErr == nil {
			firstErr = err
		}
		if !worked {
			return firstErr
		}
		createdAt := claim.CreatedAt
		cursorCreatedAt = &createdAt
		cursorID = claim.ID
	}
	if firstErr != nil {
		return firstErr
	}
	return ctx.Err()
}

func (worker *AssetCollector) claimAfter(
	ctx context.Context,
	cursorCreatedAt *time.Time,
	cursorID string,
) (claimedAssetDeletion, bool, error) {
	for {
		candidates, err := worker.listCandidates(ctx, cursorCreatedAt, cursorID)
		if err != nil || len(candidates) == 0 {
			return claimedAssetDeletion{}, false, err
		}
		for _, candidate := range candidates {
			claim, claimed, err := worker.claimCandidate(ctx, candidate.ID, candidate.DocumentID, candidate.CreatedAt)
			if err != nil {
				return claimedAssetDeletion{}, false, err
			}
			if claimed {
				return claim, true, nil
			}
		}
		if len(candidates) < assetCollectorCandidateBatchSize {
			return claimedAssetDeletion{}, false, nil
		}
		last := candidates[len(candidates)-1]
		createdAt := last.CreatedAt
		cursorCreatedAt = &createdAt
		cursorID = last.ID
	}
}

func (worker *AssetCollector) listCandidates(
	ctx context.Context,
	cursorCreatedAt *time.Time,
	cursorID string,
) ([]assetCollectorCandidate, error) {
	rows, err := worker.documents.pool.Query(ctx, `SELECT asset.id,asset.document_id,asset.created_at
		FROM document_assets asset
		WHERE `+assetEligibleWhereSQL+`
		  AND ($4::timestamptz IS NULL OR (asset.created_at,asset.id) > ($4,$5))
		ORDER BY asset.created_at,asset.id
		LIMIT $6`,
		worker.options.UploadStagingRetention.String(),
		worker.options.AssetGCGrace.String(),
		assetDeletingRecoveryGrace.Microseconds(),
		cursorCreatedAt,
		cursorID,
		assetCollectorCandidateBatchSize,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	candidates := make([]assetCollectorCandidate, 0, assetCollectorCandidateBatchSize)
	for rows.Next() {
		var candidate assetCollectorCandidate
		if err := rows.Scan(&candidate.ID, &candidate.DocumentID, &candidate.CreatedAt); err != nil {
			return nil, err
		}
		candidates = append(candidates, candidate)
	}
	return candidates, rows.Err()
}

// tryLockDocumentAssetGC takes the per-Document GC advisory lock without
// waiting. Because body saves and snapshot_document_body hold this lock in
// shared mode while uncommitted, acquiring it exclusively proves no concurrent
// reference write or snapshot is in flight for documentID without ever forming
// a lock wait edge.
func tryLockDocumentAssetGC(ctx context.Context, tx pgx.Tx, documentID string) (bool, error) {
	var locked bool
	err := tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock(hashtextextended($1,0))`,
		assetGCAdvisoryLockPrefix+documentID).Scan(&locked)
	return locked, err
}

// claimCandidate acquires the non-blocking per-Document GC fence and asset row
// lock before re-checking references, avoiding both uncommitted-reference races
// and blocking lock-order cycles. Referenced recovery candidates are claimed in
// gc_pending (never deleting) so older collectors cannot reclaim them.
func (worker *AssetCollector) claimCandidate(ctx context.Context, assetID, documentID string, createdAt time.Time) (claimedAssetDeletion, bool, error) {
	tx, err := worker.documents.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return claimedAssetDeletion{}, false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	locked, err := tryLockDocumentAssetGC(ctx, tx, documentID)
	if err != nil || !locked {
		return claimedAssetDeletion{}, false, err
	}

	var claim claimedAssetDeletion
	claim.CreatedAt = createdAt
	var referenced bool
	err = tx.QueryRow(ctx, `SELECT asset.id,asset.document_id,asset.content_object_id,asset.sha256,
			asset.status,`+assetReferencedSQL+`
		FROM document_assets asset
		WHERE asset.id=$4
		  AND `+assetEligibleWhereSQL+`
		FOR UPDATE OF asset SKIP LOCKED`,
		worker.options.UploadStagingRetention.String(),
		worker.options.AssetGCGrace.String(),
		assetDeletingRecoveryGrace.Microseconds(),
		assetID,
	).Scan(&claim.ID, &claim.DocumentID, &claim.ObjectID, &claim.SHA256, &claim.PriorStatus, &referenced)
	if errors.Is(err, pgx.ErrNoRows) {
		return claimedAssetDeletion{}, false, nil
	}
	if err != nil {
		return claimedAssetDeletion{}, false, err
	}
	claim.Recover = referenced
	if referenced {
		claim.ClaimStatus = "gc_pending"
		if err := tx.QueryRow(ctx, `UPDATE document_assets SET status='gc_pending',
			gc_after=clock_timestamp()+($2::bigint*interval '1 microsecond'),
			updated_at=clock_timestamp()
			WHERE id=$1
			RETURNING updated_at`, claim.ID, assetDeletingRecoveryGrace.Microseconds()).Scan(&claim.ClaimedAt); err != nil {
			return claimedAssetDeletion{}, false, err
		}
	} else {
		claim.ClaimStatus = "deleting"
		if err := tx.QueryRow(ctx, `UPDATE document_assets SET status='deleting',
			gc_after=coalesce(gc_after,clock_timestamp()),
			deletion_identity=coalesce(deletion_identity,'document_asset_deletion_' || id),
			deletion_result='pending',deleting_at=coalesce(deleting_at,clock_timestamp()),
			updated_at=clock_timestamp()
			WHERE id=$1
			RETURNING updated_at`, claim.ID).Scan(&claim.ClaimedAt); err != nil {
			return claimedAssetDeletion{}, false, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return claimedAssetDeletion{}, false, err
	}
	return claim, true, nil
}

// confirmAbsentClaimForDelete revalidates a claim whose Head returned
// os.ErrNotExist without ever reverting the missing object to 'available'.
// If the document fence is busy or an import is pending, it defers as
// gc_pending; if a reference appeared for the confirmed-absent object, it
// transitions directly through gc_pending to deleted without touching storage.
func (worker *AssetCollector) confirmAbsentClaimForDelete(ctx context.Context, claim claimedAssetDeletion) (bool, error) {
	tx, err := worker.documents.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	locked, err := tryLockDocumentAssetGC(ctx, tx, claim.DocumentID)
	if err != nil {
		return false, err
	}
	if !locked {
		return false, worker.tryDeferAsGCPendingInTx(ctx, tx, claim)
	}

	var status string
	var updatedAt time.Time
	var referenced, importPending bool
	err = tx.QueryRow(ctx, `SELECT asset.status,asset.updated_at,
			`+assetReferencedSQL+`,`+assetImportPendingSQL+`
		FROM document_assets asset
		WHERE asset.id=$1
		FOR UPDATE OF asset SKIP LOCKED`, claim.ID).Scan(&status, &updatedAt, &referenced, &importPending)
	if errors.Is(err, pgx.ErrNoRows) {
		var curStatus string
		var curUpdatedAt time.Time
		checkErr := tx.QueryRow(ctx, `SELECT status,updated_at FROM document_assets WHERE id=$1`,
			claim.ID).Scan(&curStatus, &curUpdatedAt)
		if errors.Is(checkErr, pgx.ErrNoRows) || (checkErr == nil && (curStatus != claim.ClaimStatus || !curUpdatedAt.Equal(claim.ClaimedAt))) {
			return false, ErrAssetUnavailable
		}
		return false, checkErr
	}
	if err != nil {
		return false, err
	}
	if status != claim.ClaimStatus || !updatedAt.Equal(claim.ClaimedAt) {
		return false, ErrAssetUnavailable
	}
	if !referenced && !importPending {
		return true, tx.Commit(ctx)
	}
	if referenced {
		// Object bytes are already confirmed absent; transition through
		// gc_pending -> deleted without exposing 'available' or calling Delete.
		if _, err := tx.Exec(ctx, `UPDATE document_assets SET status='gc_pending',updated_at=clock_timestamp()
			WHERE id=$1 AND status=$2 AND updated_at=$3`,
			claim.ID, claim.ClaimStatus, claim.ClaimedAt); err != nil {
			return false, err
		}
		if _, err := tx.Exec(ctx, `UPDATE document_assets SET status='deleted',
			deleted_at=clock_timestamp(),deletion_result='confirmed_absent',
			failure_code=NULL,failure_evidence_hash=NULL,updated_at=clock_timestamp()
			WHERE id=$1 AND status='gc_pending'`, claim.ID); err != nil {
			return false, err
		}
		return false, tx.Commit(ctx)
	}
	return false, worker.tryDeferAsGCPendingInTx(ctx, tx, claim)
}

func (worker *AssetCollector) tryDeferAsGCPendingInTx(ctx context.Context, tx pgx.Tx, claim claimedAssetDeletion) error {
	var id string
	if err := tx.QueryRow(ctx, `SELECT id FROM document_assets
		WHERE id=$1 AND status=$2 AND updated_at=$3
		FOR UPDATE SKIP LOCKED`, claim.ID, claim.ClaimStatus, claim.ClaimedAt).Scan(&id); errors.Is(err, pgx.ErrNoRows) {
		var curStatus string
		var curUpdatedAt time.Time
		checkErr := tx.QueryRow(ctx, `SELECT status,updated_at FROM document_assets WHERE id=$1`,
			claim.ID).Scan(&curStatus, &curUpdatedAt)
		if errors.Is(checkErr, pgx.ErrNoRows) || (checkErr == nil && (curStatus != claim.ClaimStatus || !curUpdatedAt.Equal(claim.ClaimedAt))) {
			return ErrAssetUnavailable
		}
		return checkErr
	} else if err != nil {
		return err
	}
	result, err := tx.Exec(ctx, `UPDATE document_assets SET status='gc_pending',
		gc_after=clock_timestamp()+($4::bigint*interval '1 microsecond'),
		updated_at=clock_timestamp()
		WHERE id=$1 AND status=$2 AND updated_at=$3`,
		claim.ID, claim.ClaimStatus, claim.ClaimedAt, worker.options.RetryCooldown.Microseconds())
	if err != nil {
		return err
	}
	if result.RowsAffected() != 1 {
		return ErrAssetUnavailable
	}
	return tx.Commit(ctx)
}

// confirmUnreferencedOrRecover re-checks references and claim ownership under
// non-blocking locks before physically deleting an existing verified object. If
// a reference appeared after claim, it restores the asset to available; if
// another worker holds the lock or superseded the claim, it defers or fails
// without blocking.
func (worker *AssetCollector) confirmUnreferencedOrRecover(ctx context.Context, claim claimedAssetDeletion) (bool, error) {
	tx, err := worker.documents.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	locked, err := tryLockDocumentAssetGC(ctx, tx, claim.DocumentID)
	if err != nil {
		return false, err
	}
	if !locked {
		return false, worker.tryReleaseInTx(ctx, tx, claim)
	}

	var status string
	var updatedAt time.Time
	var referenced, importPending bool
	err = tx.QueryRow(ctx, `SELECT asset.status,asset.updated_at,
			`+assetReferencedSQL+`,`+assetImportPendingSQL+`
		FROM document_assets asset
		WHERE asset.id=$1
		FOR UPDATE OF asset SKIP LOCKED`, claim.ID).Scan(&status, &updatedAt, &referenced, &importPending)
	if errors.Is(err, pgx.ErrNoRows) {
		var curStatus string
		var curUpdatedAt time.Time
		checkErr := tx.QueryRow(ctx, `SELECT status,updated_at FROM document_assets WHERE id=$1`,
			claim.ID).Scan(&curStatus, &curUpdatedAt)
		if errors.Is(checkErr, pgx.ErrNoRows) || (checkErr == nil && (curStatus != claim.ClaimStatus || !curUpdatedAt.Equal(claim.ClaimedAt))) {
			return false, ErrAssetUnavailable
		}
		if checkErr != nil {
			return false, checkErr
		}
		// Still our claim, transiently locked by another transaction (such as an
		// upload retry); defer without blocking on the contended row lock.
		// AssetDeletingRecoveryGrace reclaims the claim if the other transaction
		// never finishes.
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if status != claim.ClaimStatus || !updatedAt.Equal(claim.ClaimedAt) {
		return false, ErrAssetUnavailable
	}
	if !referenced && !importPending {
		return true, tx.Commit(ctx)
	}
	if referenced {
		if _, err := tx.Exec(ctx, restoreAvailableAssetSQL, claim.ID, claim.ClaimStatus, claim.ClaimedAt); err != nil {
			return false, err
		}
		return false, tx.Commit(ctx)
	}
	if err := worker.tryReleaseInTx(ctx, tx, claim); err != nil {
		return false, err
	}
	return false, nil
}

// releasedClaimStatus returns the safe status to revert a claim to when
// deferring before object deletion. Reclaimed 'deleting' rows always step down
// to 'gc_pending' so releasing never triggers guard_document_asset_gc_deletion
// or strands the row behind assetDeletingRecoveryGrace.
func releasedClaimStatus(priorStatus string) string {
	if priorStatus == "deleting" {
		return "gc_pending"
	}
	return priorStatus
}

// tryReleaseInTx attempts to revert the claim without blocking when another
// transaction holds the asset row lock.
func (worker *AssetCollector) tryReleaseInTx(ctx context.Context, tx pgx.Tx, claim claimedAssetDeletion) error {
	var id string
	if err := tx.QueryRow(ctx, `SELECT id FROM document_assets
		WHERE id=$1 AND status=$2 AND updated_at=$3
		FOR UPDATE SKIP LOCKED`, claim.ID, claim.ClaimStatus, claim.ClaimedAt).Scan(&id); errors.Is(err, pgx.ErrNoRows) {
		var curStatus string
		var curUpdatedAt time.Time
		checkErr := tx.QueryRow(ctx, `SELECT status,updated_at FROM document_assets WHERE id=$1`,
			claim.ID).Scan(&curStatus, &curUpdatedAt)
		if errors.Is(checkErr, pgx.ErrNoRows) || (checkErr == nil && (curStatus != claim.ClaimStatus || !curUpdatedAt.Equal(claim.ClaimedAt))) {
			return ErrAssetUnavailable
		}
		return checkErr
	} else if err != nil {
		return err
	}
	releaseStatus := releasedClaimStatus(claim.PriorStatus)
	var rowsAffected int64
	if releaseStatus != "gc_pending" {
		result, err := tx.Exec(ctx, `UPDATE document_assets SET status=$2,
			gc_after=NULL,deletion_identity=NULL,deletion_result=NULL,deleting_at=NULL,
			updated_at=clock_timestamp()
			WHERE id=$1 AND status=$3 AND updated_at=$4`,
			claim.ID, releaseStatus, claim.ClaimStatus, claim.ClaimedAt)
		if err != nil {
			return err
		}
		rowsAffected = result.RowsAffected()
	} else {
		result, err := tx.Exec(ctx, `UPDATE document_assets SET status='gc_pending',updated_at=clock_timestamp()
			WHERE id=$1 AND status=$2 AND updated_at=$3`,
			claim.ID, claim.ClaimStatus, claim.ClaimedAt)
		if err != nil {
			return err
		}
		rowsAffected = result.RowsAffected()
	}
	if rowsAffected != 1 {
		return ErrAssetUnavailable
	}
	return tx.Commit(ctx)
}

func (worker *AssetCollector) restoreAvailable(ctx context.Context, claim claimedAssetDeletion) error {
	return worker.tryFinishClaim(ctx, claim, restoreAvailableAssetSQL,
		claim.ID, claim.ClaimStatus, claim.ClaimedAt)
}

// releaseWithCooldown reverts a claim after a pre-delete error and defers it
// for RetryCooldown without blocking on a contended row lock so a failing
// asset cannot starve newer candidates.
func (worker *AssetCollector) releaseWithCooldown(ctx context.Context, claim claimedAssetDeletion, cause error) error {
	releaseStatus := releasedClaimStatus(claim.PriorStatus)
	var err error
	if releaseStatus != "gc_pending" {
		err = worker.tryUpdateClaimed(ctx, claim, `UPDATE document_assets SET status=$2,
			deletion_identity=NULL,deletion_result=NULL,deleting_at=NULL,
			gc_after=clock_timestamp()+($5::bigint*interval '1 microsecond'),
			updated_at=clock_timestamp()
		WHERE id=$1 AND status=$3 AND updated_at=$4`,
			claim.ID, releaseStatus, claim.ClaimStatus, claim.ClaimedAt, worker.options.RetryCooldown.Microseconds())
	} else {
		err = worker.tryUpdateClaimed(ctx, claim, `UPDATE document_assets SET status='gc_pending',
			gc_after=clock_timestamp()+($4::bigint*interval '1 microsecond'),
			updated_at=clock_timestamp()
		WHERE id=$1 AND status=$2 AND updated_at=$3`,
			claim.ID, claim.ClaimStatus, claim.ClaimedAt, worker.options.RetryCooldown.Microseconds())
	}
	return errors.Join(cause, err)
}

// markDeleteRetry records an ambiguous object deletion failure as gc_pending
// instead of restoring available, so the asset cannot be attached or restored
// before the next sweep verifies whether storage already removed the object.
func (worker *AssetCollector) markDeleteRetry(ctx context.Context, claim claimedAssetDeletion, cause error) error {
	err := worker.tryUpdateClaimed(ctx, claim, `UPDATE document_assets SET status='gc_pending',
		gc_after=clock_timestamp()+($4::bigint*interval '1 microsecond'),
		updated_at=clock_timestamp()
	WHERE id=$1 AND status=$2 AND updated_at=$3`,
		claim.ID, claim.ClaimStatus, claim.ClaimedAt, worker.options.RetryCooldown.Microseconds())
	return errors.Join(cause, err)
}

func (worker *AssetCollector) tryUpdateClaimed(
	ctx context.Context,
	claim claimedAssetDeletion,
	query string,
	args ...any,
) error {
	tx, err := worker.documents.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var id string
	if err := tx.QueryRow(ctx, `SELECT id FROM document_assets
		WHERE id=$1 AND status=$2 AND updated_at=$3
		FOR UPDATE SKIP LOCKED`, claim.ID, claim.ClaimStatus, claim.ClaimedAt).Scan(&id); errors.Is(err, pgx.ErrNoRows) {
		return nil
	} else if err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, query, args...); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// tryFinishClaim applies a terminal or recovery update without blocking on a
// contended row lock. If another worker superseded the claim it returns
// ErrAssetUnavailable; if our claim is only transiently locked it defers so
// RunSweep continues processing independent candidates.
func (worker *AssetCollector) tryFinishClaim(
	ctx context.Context,
	claim claimedAssetDeletion,
	query string,
	args ...any,
) error {
	tx, err := worker.documents.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var id string
	if err := tx.QueryRow(ctx, `SELECT id FROM document_assets
		WHERE id=$1 AND status=$2 AND updated_at=$3
		FOR UPDATE SKIP LOCKED`, claim.ID, claim.ClaimStatus, claim.ClaimedAt).Scan(&id); errors.Is(err, pgx.ErrNoRows) {
		var curStatus string
		var curUpdatedAt time.Time
		checkErr := tx.QueryRow(ctx, `SELECT status,updated_at FROM document_assets WHERE id=$1`,
			claim.ID).Scan(&curStatus, &curUpdatedAt)
		if errors.Is(checkErr, pgx.ErrNoRows) || (checkErr == nil && (curStatus != claim.ClaimStatus || !curUpdatedAt.Equal(claim.ClaimedAt))) {
			return ErrAssetUnavailable
		}
		return checkErr
	} else if err != nil {
		return err
	}
	result, err := tx.Exec(ctx, query, args...)
	if err != nil {
		return err
	}
	if result.RowsAffected() != 1 {
		return ErrAssetUnavailable
	}
	return tx.Commit(ctx)
}

func (worker *AssetCollector) finish(ctx context.Context, claim claimedAssetDeletion) error {
	return worker.tryFinishClaim(ctx, claim, `UPDATE document_assets SET status='deleted',
		deleted_at=clock_timestamp(),deletion_result='confirmed_absent',
		failure_code=NULL,failure_evidence_hash=NULL,updated_at=clock_timestamp()
	WHERE id=$1 AND status=$2 AND updated_at=$3`, claim.ID, claim.ClaimStatus, claim.ClaimedAt)
}

func (worker *AssetCollector) quarantine(
	ctx context.Context,
	claim claimedAssetDeletion,
	observedSize int64,
	observedSHA string,
) error {
	evidence := sha256.Sum256([]byte(claim.ID + "\x00" + observedSHA))
	return worker.tryFinishClaim(ctx, claim, `UPDATE document_assets SET status='quarantined',
		observed_size_bytes=$4,observed_sha256=$5,observed_at=clock_timestamp(),
		deletion_result='hash_conflict',failure_code='delete_hash_conflict',failure_evidence_hash=$6,
		quarantined_at=clock_timestamp(),updated_at=clock_timestamp()
	WHERE id=$1 AND status=$2 AND updated_at=$3`,
		claim.ID, claim.ClaimStatus, claim.ClaimedAt, observedSize, observedSHA, hex.EncodeToString(evidence[:]))
}
