package messagecreation

import (
	"context"
	"errors"
	"sort"

	"github.com/jackc/pgx/v5"
)

type DocumentResource struct {
	Kind         string `json:"kind"`
	SegmentIndex int    `json:"segment_index"`
	Status       string `json:"status"`
	DocumentID   string `json:"document_id"`
	VersionID    string `json:"version_id,omitempty"`
	RevisionID   string `json:"revision_id,omitempty"`
	Name         string `json:"name"`
}

// CaptureDocumentResourcesTx snapshots authorized live reference heads as part
// of the original private-message receipt; replay never resolves a newer head.
func CaptureDocumentResourcesTx(ctx context.Context, tx pgx.Tx, tenantID string, segments []Segment) ([]DocumentResource, error) {
	type capturedDocument struct {
		name       string
		versionID  string
		revisionID string
	}
	uniqueDocIDs := make([]string, 0, len(segments))
	seen := make(map[string]struct{}, len(segments))
	for _, segment := range segments {
		if segment.Type != "document" && segment.Type != "file" {
			continue
		}
		if _, ok := seen[segment.DocumentID]; ok {
			continue
		}
		seen[segment.DocumentID] = struct{}{}
		uniqueDocIDs = append(uniqueDocIDs, segment.DocumentID)
	}
	sort.Strings(uniqueDocIDs)
	captured := make(map[string]capturedDocument, len(uniqueDocIDs))
	for _, docID := range uniqueDocIDs {
		var row capturedDocument
		// Materialize FOR SHARE on documents in canonical document ID order before
		// invoking snapshot_document_body so PostgreSQL preserves canonical
		// documents -> document_bodies lock order without multi-document cycles.
		err := tx.QueryRow(ctx, `WITH locked AS MATERIALIZED (
			SELECT d.id,d.title,coalesce(d.current_version_id,'') AS version_id
			FROM documents d
			WHERE d.id=$1 AND d.tenant_id=$2 AND d.status='active'
			FOR SHARE OF d
		)
		SELECT locked.title,locked.version_id,coalesce(snapshot_document_body(locked.id),'')
		FROM locked`, docID, tenantID).Scan(&row.name, &row.versionID, &row.revisionID)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrInvalidDocument
		}
		if err != nil {
			return nil, err
		}
		captured[docID] = row
	}
	result := []DocumentResource{}
	for index, segment := range segments {
		if segment.Type != "document" && segment.Type != "file" {
			continue
		}
		row := captured[segment.DocumentID]
		resource := DocumentResource{
			Kind: "document", SegmentIndex: index, Status: "reused",
			DocumentID: segment.DocumentID, Name: row.name,
			VersionID: row.versionID, RevisionID: row.revisionID,
		}
		if segment.Type == "file" {
			resource.VersionID = segment.DocumentVersionID
			resource.RevisionID = ""
		}
		if resource.VersionID == "" && resource.RevisionID == "" {
			return nil, ErrInvalidDocument
		}
		result = append(result, resource)
	}
	return result, nil
}
