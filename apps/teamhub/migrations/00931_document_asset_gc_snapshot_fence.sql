-- +goose Up
-- Enforce Document asset GC safety inside PostgreSQL so both current and
-- mixed-version TeamHub / Document Runtime processes observe the same
-- invariants during rolling upgrades:
-- - Install the document_bodies and document_assets triggers in canonical
--   document_bodies -> document_assets table order first so ACCESS EXCLUSIVE
--   locks are acquired cleanly without lock-upgrade deadlocks, then reconcile
--   any pre-existing 'deleting' assets still referenced by a live body or
--   retained Revision into 'gc_pending' inside the same transaction so older
--   TeamHub collectors cannot reclaim or finalize them during rolling upgrades.
-- - guard_document_body_asset_references runs BEFORE UPDATE OF asset_ids
--   (initial document_bodies inserts happen inside TeamHub-owned creation,
--   import, or duplicate transactions where assets are created alongside the
--   body or shielded by native_import_status='pending'). It takes the shared
--   per-Document GC advisory lock and rejects attaching newly added asset IDs
--   that are not currently 'available' (using SQLSTATE 23514 so even older
--   Runtimes classify the rejection as permanent instead of retrying forever).
--   It locks each newly attached document_assets row FOR SHARE (conflicting
--   with UPDATE document_assets SET status='deleting' FOR NO KEY UPDATE) so
--   REPEATABLE READ writers abort with 40001 instead of reading a stale
--   snapshot.
-- - guard_document_asset_gc_deletion requires READ COMMITTED isolation and
--   blocks transitioning any asset into 'deleting' (including legacy
--   deleting -> deleting reclaims) or marking a non-gc_pending asset 'deleted'
--   while a body write/snapshot holds the per-Document GC fence or while a
--   live body or retained Document Revision still references it.
-- - snapshot_document_body takes the shared per-Document GC advisory lock and
--   locks document_bodies FOR SHARE (without adding a documents lock that would
--   invert lock order with mixed-version Runtime/TeamHub callers).
-- - record_document_history_point takes the shared per-Document GC advisory
--   lock and document_bodies FOR NO KEY UPDATE before snapshotting so
--   concurrent History point writers serialize cleanly without lock-upgrade
--   deadlocks.

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.guard_document_body_asset_references() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    asset_id_to_check text;
    asset_status text;
BEGIN
    IF cardinality(NEW.asset_ids) = 0 THEN
        RETURN NEW;
    END IF;
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('document_asset_gc:' || NEW.document_id, 0));
    FOR asset_id_to_check IN
        SELECT DISTINCT ref.id
        FROM unnest(NEW.asset_ids) AS ref(id)
        WHERE NOT (ref.id = ANY(OLD.asset_ids))
        ORDER BY ref.id
    LOOP
        SELECT asset.status INTO asset_status
        FROM document_assets asset
        WHERE asset.document_id = NEW.document_id
          AND asset.id = asset_id_to_check
        FOR SHARE;
        IF NOT FOUND OR asset_status <> 'available' THEN
            RAISE EXCEPTION 'Document Asset % is unavailable for body attachment', asset_id_to_check
                USING ERRCODE = '23514', CONSTRAINT = 'document_bodies_available_assets';
        END IF;
    END LOOP;
    RETURN NEW;
END $$;
-- +goose StatementEnd

DROP TRIGGER IF EXISTS document_body_asset_references ON public.document_bodies;
CREATE TRIGGER document_body_asset_references
    BEFORE UPDATE OF asset_ids ON public.document_bodies
    FOR EACH ROW
    EXECUTE FUNCTION public.guard_document_body_asset_references();

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.guard_document_asset_gc_deletion() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    -- Block every claim or reclaim into 'deleting' (including legacy
    -- deleting -> deleting reclaims) and any direct transition from
    -- available/planned/stored into 'deleted' unless running under READ
    -- COMMITTED, holding the exclusive per-Document GC advisory fence, and
    -- confirmed unreferenced by both document_bodies and document_revisions.
    IF NEW.status = 'deleting'
       OR (OLD.status IN ('available', 'planned', 'stored') AND NEW.status = 'deleted') THEN
        IF current_setting('transaction_isolation') <> 'read committed' THEN
            RAISE EXCEPTION 'Document Asset % GC transitions require READ COMMITTED isolation', NEW.id
                USING ERRCODE = '23514', CONSTRAINT = 'document_assets_gc_unreferenced';
        END IF;
        IF NOT pg_try_advisory_xact_lock(hashtextextended('document_asset_gc:' || NEW.document_id, 0)) THEN
            RAISE EXCEPTION 'Document Asset % cannot be collected while a document write or snapshot is in flight', NEW.id
                USING ERRCODE = '23514', CONSTRAINT = 'document_assets_gc_unreferenced';
        END IF;
        IF EXISTS (
            SELECT 1 FROM document_bodies body
            WHERE body.document_id = NEW.document_id
              AND NEW.id = ANY(body.asset_ids)
        ) OR EXISTS (
            SELECT 1 FROM document_revisions revision
            WHERE revision.document_id = NEW.document_id
              AND revision.asset_manifest <> '[]'::jsonb
              AND revision.asset_manifest @> jsonb_build_array(jsonb_build_object('asset_id', NEW.id))
        ) THEN
            RAISE EXCEPTION 'Document Asset % is still referenced by live body or retained revision', NEW.id
                USING ERRCODE = '23514', CONSTRAINT = 'document_assets_gc_unreferenced';
        END IF;
    ELSIF OLD.status = 'deleting' AND NEW.status = 'deleted' THEN
        -- Block an in-flight pre-migration collector from finalizing a
        -- referenced 'deleting' row as 'deleted'. Confirmed-absent recovery
        -- for referenced rows transitions through 'gc_pending' instead.
        IF current_setting('transaction_isolation') <> 'read committed' THEN
            RAISE EXCEPTION 'Document Asset % GC completion requires READ COMMITTED isolation', NEW.id
                USING ERRCODE = '23514', CONSTRAINT = 'document_assets_gc_unreferenced';
        END IF;
        IF EXISTS (
            SELECT 1 FROM document_bodies body
            WHERE body.document_id = NEW.document_id
              AND NEW.id = ANY(body.asset_ids)
        ) OR EXISTS (
            SELECT 1 FROM document_revisions revision
            WHERE revision.document_id = NEW.document_id
              AND revision.asset_manifest <> '[]'::jsonb
              AND revision.asset_manifest @> jsonb_build_array(jsonb_build_object('asset_id', NEW.id))
        ) THEN
            RAISE EXCEPTION 'Document Asset % is still referenced by live body or retained revision', NEW.id
                USING ERRCODE = '23514', CONSTRAINT = 'document_assets_gc_unreferenced';
        END IF;
    END IF;
    RETURN NEW;
END $$;
-- +goose StatementEnd

DROP TRIGGER IF EXISTS document_asset_gc_deletion_guard ON public.document_assets;
CREATE TRIGGER document_asset_gc_deletion_guard
    BEFORE UPDATE OF status, updated_at ON public.document_assets
    FOR EACH ROW
    EXECUTE FUNCTION public.guard_document_asset_gc_deletion();

UPDATE public.document_assets asset
SET status = 'gc_pending',
    available_at = coalesce(asset.available_at, asset.stored_at, asset.created_at),
    updated_at = clock_timestamp()
WHERE asset.status = 'deleting'
  AND (
      EXISTS (
          SELECT 1 FROM public.document_bodies body
          WHERE body.document_id = asset.document_id
            AND asset.id = ANY(body.asset_ids)
      ) OR EXISTS (
          SELECT 1 FROM public.document_revisions revision
          WHERE revision.document_id = asset.document_id
            AND revision.asset_manifest <> '[]'::jsonb
            AND revision.asset_manifest @> jsonb_build_array(jsonb_build_object('asset_id', asset.id))
      )
  );

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.snapshot_document_body(target_document_id text) RETURNS text
    LANGUAGE plpgsql
    AS $$
DECLARE
    body document_bodies%ROWTYPE;
    fingerprint text;
    snapshot_id text;
BEGIN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('document_asset_gc:' || target_document_id, 0));
    SELECT * INTO body FROM document_bodies WHERE document_id=target_document_id FOR SHARE;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    SELECT revision.id INTO snapshot_id FROM document_revisions revision
    WHERE revision.document_id=body.document_id AND revision.persisted_seq=body.seq;
    IF FOUND THEN
        RETURN snapshot_id;
    END IF;
    fingerprint := encode(sha256(body.state),'hex');
    snapshot_id := 'document_revision_body_'
        || left(encode(sha256(convert_to(body.document_id||':'||body.seq,'UTF8')),'hex'),32);
    INSERT INTO document_revisions(
        id,tenant_id,document_id,persisted_seq,state_vector,full_state_fingerprint,
        state_status,state_bytes,state_bytes_sha256,asset_manifest,thread_manifest,created_by_actor_id
    )
    SELECT snapshot_id,document.tenant_id,body.document_id,body.seq,body.state_vector,fingerprint,
        'available',body.state,fingerprint,
        coalesce((SELECT jsonb_agg(jsonb_build_object(
                'asset_id',asset.id,'sha256',asset.sha256,'size_bytes',asset.size_bytes)
                ORDER BY asset.id COLLATE "C")
            FROM document_assets asset
            WHERE asset.document_id=body.document_id AND asset.id=ANY(body.asset_ids)),'[]'::jsonb),
        body.thread_ids,
        coalesce(body.last_editor_ids[cardinality(body.last_editor_ids)],document.creator_actor_id)
    FROM documents document WHERE document.id=body.document_id
    ON CONFLICT DO NOTHING;
    RETURN snapshot_id;
END $$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.record_document_history_point(target_document_id text, point_trigger text) RETURNS text
    LANGUAGE plpgsql
    AS $$
DECLARE
    point_id text;
    point document_revisions%ROWTYPE;
    editors text[];
BEGIN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('document_asset_gc:' || target_document_id, 0));
    PERFORM 1 FROM document_bodies WHERE document_id=target_document_id FOR NO KEY UPDATE;
    point_id := snapshot_document_body(target_document_id);
    IF point_id IS NULL THEN
        RETURN NULL;
    END IF;
    SELECT * INTO point FROM document_revisions WHERE id=point_id FOR UPDATE;
    IF point.history_trigger IS NOT NULL THEN
        RETURN point_id;
    END IF;
    SELECT body.last_editor_ids INTO editors FROM document_bodies body
    WHERE body.document_id=target_document_id AND body.seq=point.persisted_seq;
    IF coalesce(cardinality(editors),0)=0 THEN
        editors := ARRAY[point.created_by_actor_id];
    END IF;
    UPDATE document_revisions SET history_trigger=point_trigger,
        history_contributor_ids=ARRAY(SELECT DISTINCT editor FROM unnest(editors) editor
                                      ORDER BY editor),
        history_recorded_at=clock_timestamp()
    WHERE id=point_id;
    UPDATE document_bodies SET last_editor_ids='{}'
    WHERE document_id=target_document_id AND seq=point.persisted_seq
      AND cardinality(last_editor_ids)>0;
    PERFORM publish_teamhub_realtime_wake('tenant:'||point.tenant_id,'invalidate.document',
        target_document_id,0,0);
    PERFORM enqueue_document_text_sync(target_document_id);
    RETURN point_id;
END $$;
-- +goose StatementEnd

-- +goose Down
-- Only roll back after all upgraded TeamHub workers are drained and no
-- gc_pending rows remain requiring revision-aware recovery.
DROP TRIGGER IF EXISTS document_asset_gc_deletion_guard ON public.document_assets;
DROP FUNCTION IF EXISTS public.guard_document_asset_gc_deletion();
DROP TRIGGER IF EXISTS document_body_asset_references ON public.document_bodies;
DROP FUNCTION IF EXISTS public.guard_document_body_asset_references();

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.record_document_history_point(target_document_id text, point_trigger text) RETURNS text
    LANGUAGE plpgsql
    AS $$
DECLARE
    point_id text;
    point document_revisions%ROWTYPE;
    editors text[];
BEGIN
    point_id := snapshot_document_body(target_document_id);
    IF point_id IS NULL THEN
        RETURN NULL;
    END IF;
    SELECT * INTO point FROM document_revisions WHERE id=point_id FOR UPDATE;
    IF point.history_trigger IS NOT NULL THEN
        RETURN point_id;
    END IF;
    SELECT body.last_editor_ids INTO editors FROM document_bodies body
    WHERE body.document_id=target_document_id AND body.seq=point.persisted_seq;
    IF coalesce(cardinality(editors),0)=0 THEN
        editors := ARRAY[point.created_by_actor_id];
    END IF;
    UPDATE document_revisions SET history_trigger=point_trigger,
        history_contributor_ids=ARRAY(SELECT DISTINCT editor FROM unnest(editors) editor
                                      ORDER BY editor),
        history_recorded_at=clock_timestamp()
    WHERE id=point_id;
    UPDATE document_bodies SET last_editor_ids='{}'
    WHERE document_id=target_document_id AND seq=point.persisted_seq
      AND cardinality(last_editor_ids)>0;
    PERFORM publish_teamhub_realtime_wake('tenant:'||point.tenant_id,'invalidate.document',
        target_document_id,0,0);
    PERFORM enqueue_document_text_sync(target_document_id);
    RETURN point_id;
END $$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.snapshot_document_body(target_document_id text) RETURNS text
    LANGUAGE plpgsql
    AS $$
DECLARE
    body document_bodies%ROWTYPE;
    fingerprint text;
    snapshot_id text;
BEGIN
    SELECT * INTO body FROM document_bodies WHERE document_id=target_document_id;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    SELECT revision.id INTO snapshot_id FROM document_revisions revision
    WHERE revision.document_id=body.document_id AND revision.persisted_seq=body.seq;
    IF FOUND THEN
        RETURN snapshot_id;
    END IF;
    fingerprint := encode(sha256(body.state),'hex');
    snapshot_id := 'document_revision_body_'
        || left(encode(sha256(convert_to(body.document_id||':'||body.seq,'UTF8')),'hex'),32);
    INSERT INTO document_revisions(
        id,tenant_id,document_id,persisted_seq,state_vector,full_state_fingerprint,
        state_status,state_bytes,state_bytes_sha256,asset_manifest,thread_manifest,created_by_actor_id
    )
    SELECT snapshot_id,document.tenant_id,body.document_id,body.seq,body.state_vector,fingerprint,
        'available',body.state,fingerprint,
        coalesce((SELECT jsonb_agg(jsonb_build_object(
                'asset_id',asset.id,'sha256',asset.sha256,'size_bytes',asset.size_bytes)
                ORDER BY asset.id COLLATE "C")
            FROM document_assets asset
            WHERE asset.document_id=body.document_id AND asset.id=ANY(body.asset_ids)),'[]'::jsonb),
        body.thread_ids,
        coalesce(body.last_editor_ids[cardinality(body.last_editor_ids)],document.creator_actor_id)
    FROM documents document WHERE document.id=body.document_id
    ON CONFLICT DO NOTHING;
    RETURN snapshot_id;
END $$;
-- +goose StatementEnd
