-- +goose NO TRANSACTION
-- +goose Up
-- Build the partial GIN index concurrently outside migration 00931's trigger
-- installation transaction so document_bodies and document_assets writes are
-- never stalled while indexing large document_revisions tables.
CREATE INDEX CONCURRENTLY IF NOT EXISTS document_revisions_asset_manifest_idx
    ON public.document_revisions USING gin (asset_manifest jsonb_path_ops)
    WHERE (asset_manifest <> '[]'::jsonb);

-- +goose Down
DROP INDEX CONCURRENTLY IF EXISTS public.document_revisions_asset_manifest_idx;
