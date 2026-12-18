package document

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const maxReplaceMarkdownBytes = 1 << 20

// ReplaceMarkdownInput replaces a native Document's body from Markdown for
// single-user editing (such as mobile Mail Canvas and Markdown editing).
type ReplaceMarkdownInput struct {
	AccountID         string
	DocumentID        string
	Markdown          string
	Title             *string
	ExpectedUpdatedAt *time.Time
}

// ReplaceMarkdown converts Markdown through the Document Runtime, atomically
// replaces the live native body guarded by its current body sequence (and
// optional expected updated_at), optionally updates the title, and records a
// History checkpoint.
func (s *Service) ReplaceMarkdown(ctx context.Context, input ReplaceMarkdownInput) (Document, error) {
	trimmedTitle, err := validateReplaceMarkdownInput(input)
	if err != nil {
		return Document{}, err
	}
	if s == nil || s.pool == nil {
		return Document{}, ErrInvalidInput
	}
	if s.runtime == nil {
		return Document{}, ErrRuntimeUnavailable
	}

	readTx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return Document{}, err
	}
	defer func() { _ = readTx.Rollback(ctx) }()

	docValue, err := get(ctx, readTx, input.AccountID, input.DocumentID)
	if err != nil {
		return Document{}, err
	}
	if !docValue.Capabilities.Write || docValue.DraftCapability != "write" {
		return Document{}, ErrNotFound
	}
	if input.ExpectedUpdatedAt != nil && !docValue.UpdatedAt.UTC().Truncate(time.Microsecond).Equal(input.ExpectedUpdatedAt.UTC().Truncate(time.Microsecond)) {
		return Document{}, ErrVersionConflict
	}
	actorID, err := resolveActiveHumanActorTx(ctx, readTx, input.AccountID, docValue.TenantID)
	if err != nil {
		return Document{}, err
	}
	var currentSeq int64
	var bodyAssetIDs []string
	if err := readTx.QueryRow(ctx, `SELECT seq, COALESCE(asset_ids, '{}') FROM document_bodies WHERE document_id=$1`, input.DocumentID).Scan(&currentSeq, &bodyAssetIDs); errors.Is(err, pgx.ErrNoRows) {
		return Document{}, ErrInvalidInput
	} else if err != nil {
		return Document{}, err
	}
	assetRows, err := readTx.Query(ctx, `
		SELECT id, media_type FROM document_assets
		WHERE tenant_id=$1 AND document_id=$2 AND status='available'
		ORDER BY id COLLATE "C"`, docValue.TenantID, input.DocumentID)
	if err != nil {
		return Document{}, err
	}
	defer assetRows.Close()
	allowedAssetIDs := []string{}
	availableMediaTypes := map[string]string{}
	for assetRows.Next() {
		var id, mediaType string
		if err := assetRows.Scan(&id, &mediaType); err != nil {
			return Document{}, err
		}
		availableMediaTypes[id] = mediaType
		if isImageMediaType(mediaType) {
			allowedAssetIDs = append(allowedAssetIDs, id)
		}
	}
	if err := assetRows.Err(); err != nil {
		return Document{}, err
	}
	// Whole-Markdown re-import cannot preserve file/audio/video blocks (which
	// Markdown exports as plain links). Refuse replacement when the live body
	// references non-image or unavailable media assets so attachments are never
	// silently dropped.
	for _, assetID := range bodyAssetIDs {
		mediaType, ok := availableMediaTypes[assetID]
		if !ok || !isImageMediaType(mediaType) {
			return Document{}, ErrInvalidInput
		}
	}
	if err := readTx.Commit(ctx); err != nil {
		return Document{}, err
	}

	imported, err := s.runtime.Import(ctx, ImportRequest{
		OperationID:     uuid.NewString(),
		SourceKind:      importMarkdown,
		SourceBytes:     []byte(input.Markdown),
		AllowedAssetIDs: allowedAssetIDs,
	})
	if err != nil {
		return Document{}, markdownError(err)
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return Document{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	currentDoc, err := get(ctx, tx, input.AccountID, input.DocumentID)
	if err != nil {
		return Document{}, err
	}
	if !currentDoc.Capabilities.Write || currentDoc.DraftCapability != "write" {
		return Document{}, ErrNotFound
	}
	if input.ExpectedUpdatedAt != nil && !currentDoc.UpdatedAt.UTC().Truncate(time.Microsecond).Equal(input.ExpectedUpdatedAt.UTC().Truncate(time.Microsecond)) {
		return Document{}, ErrVersionConflict
	}
	applied, err := s.runtime.Apply(ctx, ApplyRequest{
		DocumentID:  input.DocumentID,
		OperationID: idgen.New("document_markdown_edit"),
		ActorID:     actorID,
		ExpectedSeq: &currentSeq,
		Restore:     &RestoreChange{TargetStateBytes: imported.StateBytes},
	})
	if err != nil {
		return Document{}, err
	}
	if !applied.Applied {
		return Document{}, ErrVersionConflict
	}
	// Record the History point before setDocumentTitleTx emits document_events so
	// this transaction preserves the canonical lock order:
	// documents -> document_bodies -> document_events (lock_document_event_scopes).
	// Taking documents FOR NO KEY UPDATE first prevents lock-upgrade deadlocks
	// with concurrent readers taking documents FOR SHARE before document_bodies.
	if _, err := tx.Exec(ctx, `UPDATE documents SET updated_at=GREATEST(updated_at,clock_timestamp()) WHERE id=$1 AND tenant_id=$2`, input.DocumentID, currentDoc.TenantID); err != nil {
		return Document{}, err
	}
	if _, err := recordHistoryPointTx(ctx, tx, input.DocumentID, "manual"); err != nil {
		return Document{}, err
	}
	if trimmedTitle != "" && trimmedTitle != currentDoc.Title {
		if err := setDocumentTitleTx(ctx, tx, currentDoc.TenantID, input.DocumentID, actorID, trimmedTitle); err != nil {
			return Document{}, err
		}
	}
	if err := realtime.Invalidate(ctx, store.New(tx), realtime.Invalidation{
		TenantID: currentDoc.TenantID,
		Resource: realtime.InvalidateDocument,
		ID:       input.DocumentID,
	}); err != nil {
		return Document{}, err
	}
	updated, err := get(ctx, tx, input.AccountID, input.DocumentID)
	if err != nil {
		return Document{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Document{}, err
	}
	return updated, nil
}

func validateReplaceMarkdownInput(input ReplaceMarkdownInput) (string, error) {
	if input.AccountID == "" || input.DocumentID == "" {
		return "", ErrInvalidInput
	}
	if len(input.Markdown) > maxReplaceMarkdownBytes || !utf8.ValidString(input.Markdown) {
		return "", ErrInvalidInput
	}
	if input.Title == nil {
		return "", nil
	}
	trimmed := strings.TrimSpace(*input.Title)
	if !ValidDocumentTitle(trimmed) {
		return "", ErrInvalidInput
	}
	return trimmed, nil
}

func isImageMediaType(mediaType string) bool {
	return strings.HasPrefix(strings.ToLower(strings.TrimSpace(mediaType)), "image/")
}
