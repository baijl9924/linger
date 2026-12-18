import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { documentBodyStore } from "../../src/document/bodies.js";

// Explicit opt-in to a disposable localhost database; the test works in its
// own schema with just the columns the body store reads and writes.
const testDatabase = process.env.MEMORY_SOURCE_TEST_DATABASE_URL;

describe.runIf(Boolean(testDatabase))(
  "Document body store in PostgreSQL",
  () => {
    let sql: postgres.Sql;
    beforeAll(async () => {
      const url = new URL(testDatabase!);
      if (
        url.pathname !== "/memory_source_test" ||
        !["127.0.0.1", "localhost"].includes(url.hostname)
      )
        throw new Error(
          "Use an isolated localhost memory_source_test database",
        );
      const admin = postgres(testDatabase!, {
        max: 1,
        onnotice: () => undefined,
      });
      await admin.unsafe(`
        DROP SCHEMA IF EXISTS document_body_store_test CASCADE;
        CREATE SCHEMA document_body_store_test;
        CREATE TABLE document_body_store_test.documents (
          id text PRIMARY KEY, status text NOT NULL, format text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now() - interval '1 hour');
        CREATE TABLE document_body_store_test.document_bodies (
          document_id text PRIMARY KEY, seq bigint NOT NULL, state bytea NOT NULL,
          state_vector bytea NOT NULL, asset_ids text[] NOT NULL DEFAULT '{}',
          thread_ids text[] NOT NULL DEFAULT '{}',
          last_editor_ids text[] NOT NULL DEFAULT '{}',
          server_operations jsonb NOT NULL DEFAULT '[]',
          updated_at timestamptz NOT NULL DEFAULT now());
        CREATE TABLE document_body_store_test.document_assets (
          id text PRIMARY KEY, document_id text NOT NULL, status text NOT NULL);
        CREATE TABLE document_body_store_test.document_revisions (
          id text PRIMARY KEY,
          document_id text NOT NULL REFERENCES document_body_store_test.documents(id),
          history_trigger text, history_recorded_at timestamptz);
        CREATE FUNCTION document_body_store_test.record_document_history_point(
          target_document_id text, point_trigger text
        ) RETURNS text LANGUAGE plpgsql AS $$
        DECLARE
          point_id text := 'point_' || target_document_id || '_' || point_trigger;
        BEGIN
          PERFORM pg_advisory_xact_lock_shared(hashtextextended('document_asset_gc:' || target_document_id, 0));
          PERFORM 1 FROM document_bodies WHERE document_id = target_document_id FOR NO KEY UPDATE;
          INSERT INTO document_revisions (id, document_id, history_trigger, history_recorded_at)
          VALUES (point_id, target_document_id, point_trigger, clock_timestamp())
          ON CONFLICT (id) DO NOTHING;
          RETURN point_id;
        END $$;
        INSERT INTO document_body_store_test.documents VALUES ('document_pg', 'active', 'blocknote');
        INSERT INTO document_body_store_test.document_bodies (document_id, seq, state, state_vector)
          VALUES ('document_pg', 0, '\\x00', '\\x00');
        INSERT INTO document_body_store_test.document_assets VALUES
          ('asset_pg_available', 'document_pg', 'available'),
          ('asset_pg_deleting', 'document_pg', 'deleting'),
          ('asset_pg_deleted', 'document_pg', 'deleted');
      `);
      await admin.end({ timeout: 5 });
      sql = postgres(testDatabase!, {
        max: 2,
        onnotice: () => undefined,
        connection: { search_path: "document_body_store_test" },
      });
    });
    afterAll(async () => {
      // The store closed its client; drop the schema on a new connection.
      const admin = postgres(testDatabase!, {
        max: 1,
        onnotice: () => undefined,
      });
      await admin.unsafe(
        "DROP SCHEMA IF EXISTS document_body_store_test CASCADE",
      );
      await admin.end({ timeout: 5 });
    });

    it("finds each server change after a later one saved", async () => {
      const store = documentBodyStore(sql);
      for (const [baseSeq, id] of [
        [0, "operation_first"],
        [1, "operation_second"],
      ] as const) {
        await expect(
          store.save({
            documentId: "document_pg",
            baseSeq,
            state: Uint8Array.from([baseSeq + 1]),
            stateVector: Uint8Array.from([baseSeq + 1]),
            assetIds: [],
            threadIds: [],
            editorIds: ["actor_agent"],
            historyPoints: false,
            operation: { id, title: `Title ${id}` },
          }),
        ).resolves.toEqual({ kind: "saved", seq: baseSeq + 1 });
      }
      await expect(
        store.findOperation("document_pg", "operation_first"),
      ).resolves.toMatchObject({ seq: 1, title: "Title operation_first" });
      await expect(
        store.findOperation("document_pg", "operation_second"),
      ).resolves.toMatchObject({ seq: 2, title: "Title operation_second" });
      await store.close();
    });

    it("rejects attaching deleting/deleted assets with asset_unavailable and serializes against exclusive GC lock", async () => {
      // Self-contained fixture document so this test runs independently of
      // preceding tests and never shares sequence numbers.
      const setupSql = postgres(testDatabase!, {
        max: 2,
        onnotice: () => undefined,
        connection: { search_path: "document_body_store_test" },
      });
      const testSql = postgres(testDatabase!, {
        max: 2,
        onnotice: () => undefined,
        connection: { search_path: "document_body_store_test" },
      });
      const gcSql = postgres(testDatabase!, {
        max: 1,
        onnotice: () => undefined,
        connection: { search_path: "document_body_store_test" },
      });
      let releaseGc: (() => void) | undefined;
      let gcTxPromise: Promise<unknown> | undefined;
      try {
        await setupSql`INSERT INTO documents VALUES ('document_pg_gc', 'active', 'blocknote')`;
        await setupSql`INSERT INTO document_bodies (document_id, seq, state, state_vector)
          VALUES ('document_pg_gc', 0, '\\x00', '\\x00')`;
        await setupSql`INSERT INTO document_assets VALUES
          ('asset_pg_gc_available', 'document_pg_gc', 'available'),
          ('asset_pg_gc_deleting', 'document_pg_gc', 'deleting'),
          ('asset_pg_gc_deleted', 'document_pg_gc', 'deleted'),
          ('asset_pg_gc_raced', 'document_pg_gc', 'available')`;

        const store = documentBodyStore(testSql);
        await expect(
          store.save({
            documentId: "document_pg_gc",
            baseSeq: 0,
            state: Uint8Array.from([3]),
            stateVector: Uint8Array.from([3]),
            assetIds: ["asset_pg_gc_available"],
            threadIds: [],
            editorIds: ["actor_agent"],
            historyPoints: false,
          }),
        ).resolves.toEqual({ kind: "saved", seq: 1 });
        for (const badAssetId of [
          "asset_pg_gc_deleting",
          "asset_pg_gc_deleted",
        ]) {
          await expect(
            store.save({
              documentId: "document_pg_gc",
              baseSeq: 1,
              state: Uint8Array.from([4]),
              stateVector: Uint8Array.from([4]),
              assetIds: ["asset_pg_gc_available", badAssetId],
              threadIds: [],
              editorIds: ["actor_agent"],
              historyPoints: false,
            }),
          ).resolves.toEqual({ kind: "asset_unavailable" });
        }

        // Exercise real production store contention against an exclusive GC lock:
        // inspect pg_locks/pg_blocking_pids to verify PostgreSQL has actually
        // blocked the save on our GC backend's advisory lock before releasing it.
        let gcBackendPid = 0;
        const gcLocked = new Promise<void>((resolve, reject) => {
          gcTxPromise = gcSql
            .begin(async (tx) => {
              const pidRows = await tx<Array<{ pid: number }>>`
                SELECT pg_backend_pid() AS pid`;
              gcBackendPid = pidRows[0]!.pid;
              await tx`SELECT pg_advisory_xact_lock(hashtextextended('document_asset_gc:document_pg_gc', 0))`;
              resolve();
              await new Promise<void>((done) => {
                releaseGc = done;
              });
              await tx`UPDATE document_assets SET status='deleting' WHERE id='asset_pg_gc_raced'`;
            })
            .catch((err) => {
              reject(err);
              throw err;
            });
        });
        await gcLocked;

        const savePromise = store.save({
          documentId: "document_pg_gc",
          baseSeq: 1,
          state: Uint8Array.from([5]),
          stateVector: Uint8Array.from([5]),
          assetIds: ["asset_pg_gc_available", "asset_pg_gc_raced"],
          threadIds: [],
          editorIds: ["actor_agent"],
          historyPoints: false,
        });

        const deadline = Date.now() + 10_000;
        let blockedOnGc = false;
        while (Date.now() < deadline) {
          const rows = await setupSql<Array<{ blocked: boolean }>>`
            SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database()
                AND wait_event_type = 'Lock'
                AND wait_event = 'advisory'
                AND ${gcBackendPid} = ANY(pg_blocking_pids(pid))
            ) AS blocked`;
          if (rows[0]?.blocked) {
            blockedOnGc = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(blockedOnGc).toBe(true);

        releaseGc!();
        releaseGc = undefined;
        await gcTxPromise;
        await expect(savePromise).resolves.toEqual({
          kind: "asset_unavailable",
        });
      } finally {
        releaseGc?.();
        await gcTxPromise?.catch(() => undefined);
        await testSql.end({ timeout: 5 }).catch(() => undefined);
        await gcSql.end({ timeout: 5 }).catch(() => undefined);
        await setupSql.end({ timeout: 5 }).catch(() => undefined);
      }
    }, 15_000);

    it("completes asset-free continuous history saves without locking documents against concurrent document writers", async () => {
      const setupSql = postgres(testDatabase!, {
        max: 2,
        onnotice: () => undefined,
        connection: { search_path: "document_body_store_test" },
      });
      const testSql = postgres(testDatabase!, {
        max: 2,
        onnotice: () => undefined,
        connection: { search_path: "document_body_store_test" },
      });
      const replaceSql = postgres(testDatabase!, {
        max: 1,
        onnotice: () => undefined,
        connection: { search_path: "document_body_store_test" },
      });
      let releaseReplace: (() => void) | undefined;
      let replaceTxPromise: Promise<unknown> | undefined;
      try {
        await setupSql`INSERT INTO documents (id, status, format)
          VALUES ('document_pg_cont', 'active', 'blocknote')`;
        await setupSql`INSERT INTO document_bodies (document_id, seq, state, state_vector)
          VALUES ('document_pg_cont', 0, '\\x00', '\\x00')`;

        // Simulate ReplaceMarkdown / title-changing semantic edit holding
        // documents FOR NO KEY UPDATE before touching document_bodies.
        const replaceLocked = new Promise<void>((resolve, reject) => {
          replaceTxPromise = replaceSql
            .begin(async (tx) => {
              await tx`SELECT id FROM documents WHERE id = 'document_pg_cont' FOR NO KEY UPDATE`;
              resolve();
              await new Promise<void>((done) => {
                releaseReplace = done;
              });
              await tx`SELECT document_id FROM document_bodies
                WHERE document_id = 'document_pg_cont' FOR NO KEY UPDATE`;
            })
            .catch((err) => {
              reject(err);
              throw err;
            });
        });
        await replaceLocked;

        // Because continuous history saves do not acquire a documents row lock
        // beyond the FK FOR KEY SHARE taken by INSERT INTO document_revisions,
        // this save must complete immediately even while ReplaceMarkdown holds
        // documents FOR NO KEY UPDATE — avoiding mixed-version and upgraded deadlocks.
        const store = documentBodyStore(testSql, {
          continuousAfterMs: 1,
          idleAfterMs: 60_000,
        });
        await expect(
          store.save({
            documentId: "document_pg_cont",
            baseSeq: 0,
            state: Uint8Array.from([7]),
            stateVector: Uint8Array.from([7]),
            assetIds: [],
            threadIds: [],
            editorIds: ["actor_human"],
            historyPoints: true,
          }),
        ).resolves.toEqual({ kind: "saved", seq: 1 });

        releaseReplace!();
        releaseReplace = undefined;
        await replaceTxPromise;
        await store.close();
      } finally {
        releaseReplace?.();
        await replaceTxPromise?.catch(() => undefined);
        await testSql.end({ timeout: 5 }).catch(() => undefined);
        await replaceSql.end({ timeout: 5 }).catch(() => undefined);
        await setupSql.end({ timeout: 5 }).catch(() => undefined);
      }
    }, 15_000);
  },
);
