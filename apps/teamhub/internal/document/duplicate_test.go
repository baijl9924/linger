package document

import (
	"context"
	"fmt"
	"io"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

func TestDuplicateTitlePreservesFileExtension(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name       string
		source     string
		copyNumber int
		want       string
	}{
		{name: "markdown", source: "untitled.md", copyNumber: 1, want: "untitled copy.md"},
		{name: "numbered", source: "untitled.md", copyNumber: 2, want: "untitled copy 2.md"},
		{name: "page title", source: "Decision log", copyNumber: 1, want: "Decision log copy"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			if got := duplicateTitle(test.source, test.copyNumber); got != test.want {
				t.Fatalf("duplicateTitle(%q, %d)=%q want %q", test.source, test.copyNumber, got, test.want)
			}
		})
	}
}

func TestIsDefinitiveCommitAbort(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name string
		err  error
		want bool
	}{
		{
			name: "serialization_failure",
			err:  &pgconn.PgError{Code: "40001", Message: "could not serialize access"},
			want: true,
		},
		{
			name: "wrapped_deadlock_detected",
			err:  fmt.Errorf("commit failed: %w", &pgconn.PgError{Code: "40P01", Message: "deadlock detected"}),
			want: true,
		},
		{
			name: "pgx_tx_commit_rollback",
			err:  pgx.ErrTxCommitRollback,
			want: true,
		},
		{
			name: "transaction_resolution_unknown",
			err:  &pgconn.PgError{Code: "08007", Message: "transaction resolution unknown"},
			want: false,
		},
		{
			name: "statement_completion_unknown",
			err:  &pgconn.PgError{Code: "40003", Message: "statement completion unknown"},
			want: false,
		},
		{
			name: "connection_exception",
			err:  &pgconn.PgError{Code: "08006", Message: "connection failure"},
			want: false,
		},
		{
			name: "admin_shutdown",
			err:  &pgconn.PgError{Code: "57P01", Message: "terminating connection due to administrator command"},
			want: false,
		},
		{
			name: "ambiguous_network_eof",
			err:  io.ErrUnexpectedEOF,
			want: false,
		},
		{
			name: "ambiguous_deadline_exceeded",
			err:  context.DeadlineExceeded,
			want: false,
		},
		{
			name: "nil_error",
			err:  nil,
			want: false,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := isDefinitiveCommitAbort(tc.err); got != tc.want {
				t.Fatalf("isDefinitiveCommitAbort(%v)=%t, want %t", tc.err, got, tc.want)
			}
		})
	}
}
