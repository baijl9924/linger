package skill

import (
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestValidateManifestAndConfig(t *testing.T) {
	schema := json.RawMessage(`{"type":"object","additionalProperties":false,"required":["prefix"],"properties":{"prefix":{"type":"string","maxLength":20}}}`)
	compiled, err := ValidateManifest(schema)
	if err != nil {
		t.Fatalf("valid schema: %v", err)
	}
	if err := ValidateConfig(compiled, json.RawMessage(`{"prefix":"summary"}`)); err != nil {
		t.Fatalf("valid config: %v", err)
	}
	if err := ValidateConfig(compiled, json.RawMessage(`{"prefix":42}`)); err == nil {
		t.Fatal("schema-invalid config was accepted")
	}
	for _, value := range []string{
		`{"type":"object","properties":{"api_key":{"type":"string"}}}`,
		`{"type":"object","x-install-url":"https://example.invalid/skill"}`,
		`{"type":"object","executable":"AAAA"}`,
	} {
		if _, err := ValidateManifest(json.RawMessage(value)); err == nil {
			t.Fatalf("forbidden manifest accepted: %s", value)
		}
	}
	if _, err := ValidateManifest(json.RawMessage(`{"type":"object","description":"` + strings.Repeat("x", MaxSchemaBytes) + `"}`)); err == nil {
		t.Fatal("oversized schema was accepted")
	}
	deep := `{"type":"object"}`
	for range MaxSchemaDepth + 1 {
		deep = `{"allOf":[` + deep + `]}`
	}
	if _, err := ValidateManifest(json.RawMessage(deep)); err == nil {
		t.Fatal("overly deep schema was accepted")
	}
}

func TestRejectSensitiveConfigKeys(t *testing.T) {
	for _, value := range []string{
		`{"token":"secret"}`,
		`{"nested":{"password":"secret"}}`,
		`{"credential_value":"secret"}`,
	} {
		if err := RejectSensitiveConfig(json.RawMessage(value)); err == nil {
			t.Fatalf("sensitive config accepted: %s", value)
		}
	}
	if err := RejectSensitiveConfig(json.RawMessage(`{"output_format":"text","token_budget":100}`)); err != nil {
		t.Fatalf("non-secret config rejected: %v", err)
	}
}

func TestValidateManifestBlocksExternalAndFileMetaSchemas(t *testing.T) {
	metaPath := filepath.Join(t.TempDir(), "meta.json")
	if err := os.WriteFile(metaPath, []byte(`{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object"}`), 0o600); err != nil {
		t.Fatalf("write local metaschema: %v", err)
	}
	fileURI := (&url.URL{Scheme: "file", Path: "/" + strings.TrimPrefix(filepath.ToSlash(metaPath), "/")}).String()
	for _, external := range []string{fileURI, "https://example.invalid/meta.json"} {
		schema, err := json.Marshal(map[string]any{
			"$schema": external,
			"type":    "object",
		})
		if err != nil {
			t.Fatalf("marshal schema: %v", err)
		}
		if _, err := ValidateManifest(schema); err == nil {
			t.Fatalf("ValidateManifest loaded external metaschema %q", external)
		}
	}

	// Built-in standard draft metaschemas remain supported without external loaders.
	standard := json.RawMessage(`{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"name":{"type":"string"}}}`)
	compiled, err := ValidateManifest(standard)
	if err != nil {
		t.Fatalf("standard draft 2020-12 schema rejected: %v", err)
	}
	if err := ValidateConfig(compiled, json.RawMessage(`{"name":"ok"}`)); err != nil {
		t.Fatalf("valid config rejected by standard draft schema: %v", err)
	}
}
