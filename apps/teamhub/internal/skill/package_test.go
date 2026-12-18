package skill

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"runtime"
	"strings"
	"testing"
)

type zipEntry struct {
	name    string
	content string
	mode    os.FileMode
}

func TestSkillFrontmatterThinkingEffort(t *testing.T) {
	for _, test := range []struct {
		name, fields, want, wantExtra string
	}{
		{name: "legacy effort", fields: "effort: HIGH\n", want: "high", wantExtra: `{"effort":"high"}`},
		{name: "preferred field", fields: "effort: ultra\nthinking-effort: Off\n", want: "none", wantExtra: `{"effort":"ultra","thinking-effort":"none"}`},
		{name: "invalid preferred field", fields: "thinking-effort: null\n"},
		{name: "invalid secondary field", fields: "effort: hottest\nthinking-effort: medium\n"},
	} {
		t.Run(test.name, func(t *testing.T) {
			matter, err := decodePackageFrontmatter([]byte("name: write-report\ndescription: Write a report\n"+test.fields), true)
			if test.want == "" {
				if err == nil {
					t.Fatal("accepted invalid Skill thinking effort")
				}
				return
			}
			if err != nil || string(matter.FrontmatterExtra) != test.wantExtra {
				t.Fatalf("frontmatter extra=%s err=%v", matter.FrontmatterExtra, err)
			}
			if got := OptionalFrontmatterThinkingEffort(matter.FrontmatterExtra); got != test.want {
				t.Fatalf("effort=%q want=%q", got, test.want)
			}
		})
	}
	if got := OptionalFrontmatterThinkingEffort([]byte(`{"effort":" HIGH "}`)); got != "high" {
		t.Fatalf("effort from a sealed manifest=%q", got)
	}
}

func TestParsePackageNormalizesAndHashesFileCollection(t *testing.T) {
	flat := makeSkillZIP(t, []zipEntry{
		{name: "references/examples.md", content: "# Example\n"},
		{name: "SKILL.md", content: validSkillMarkdown("official-mock-artifact")},
	})
	wrapped := makeSkillZIP(t, []zipEntry{
		{name: "official-mock-artifact/SKILL.md", content: validSkillMarkdown("official-mock-artifact")},
		{name: "official-mock-artifact/references/examples.md", content: "# Example\n"},
	})

	first, err := ParsePackage(bytes.NewReader(flat), int64(len(flat)), DefaultPackageLimits())
	if err != nil {
		t.Fatal(err)
	}
	second, err := ParsePackage(bytes.NewReader(wrapped), int64(len(wrapped)), DefaultPackageLimits())
	if err != nil {
		t.Fatal(err)
	}
	if first.Name != "official-mock-artifact" || first.Description == "" {
		t.Fatalf("unexpected frontmatter: %+v", first.Frontmatter)
	}
	if first.SHA256 != second.SHA256 {
		t.Fatalf("equivalent packages have different hashes: %x != %x", first.SHA256, second.SHA256)
	}
	if len(first.Files) != 2 || first.Files[0].Path != "SKILL.md" || first.Files[1].Path != "references/examples.md" {
		t.Fatalf("files are not stably sorted: %+v", first.Files)
	}
	wantFileHash := sha256.Sum256([]byte(validSkillMarkdown("official-mock-artifact")))
	if first.Files[0].SHA256 != wantFileHash || first.Files[0].MediaType != "text/markdown; charset=utf-8" {
		t.Fatalf("unexpected SKILL.md metadata: %+v", first.Files[0])
	}
}

func TestParsePackagePreservesExtensionFrontmatterAsJSON(t *testing.T) {
	data := makeSkillZIP(t, []zipEntry{{
		name: "SKILL.md",
		content: `---
name: ecommerce-seo-optimizer
description: Optimizes ecommerce SEO.
version: "1.0.0"
author: BytesAgain
homepage: https://bytesagain.com
source: https://github.com/bytesagain/ai-skills
tags: [ecommerce, seo]
category: ecommerce
metadata:
  author: BytesAgain
  hermes:
    tags: [marketing, seo]
    category: seo-geo
---
`,
	}})

	pkg, err := ParsePackage(bytes.NewReader(data), int64(len(data)), DefaultPackageLimits())
	if err != nil {
		t.Fatal(err)
	}
	var extra map[string]any
	if err := json.Unmarshal(pkg.Frontmatter.FrontmatterExtra, &extra); err != nil {
		t.Fatal(err)
	}
	if extra["version"] != "1.0.0" || extra["author"] != "BytesAgain" || extra["category"] != "ecommerce" {
		t.Fatalf("unexpected extension frontmatter: %#v", extra)
	}
	tags, ok := extra["tags"].([]any)
	if !ok || len(tags) != 2 || tags[0] != "ecommerce" || tags[1] != "seo" {
		t.Fatalf("unexpected tags: %#v", extra["tags"])
	}
	metadata, ok := extra["metadata"].(map[string]any)
	if !ok {
		t.Fatalf("unexpected metadata: %#v", extra["metadata"])
	}
	hermes, ok := metadata["hermes"].(map[string]any)
	if !ok || hermes["category"] != "seo-geo" {
		t.Fatalf("unexpected nested metadata: %#v", metadata["hermes"])
	}
}

func TestCanonicalPackageDigestMatchesComputerContract(t *testing.T) {
	contents := map[string][]byte{
		"SKILL.md":       []byte("---\nname: sample-skill\ndescription: A sample local Skill\n---\n\n# Sample\n"),
		"scripts/run.sh": []byte("#!/bin/sh\nexit 0\n"),
	}
	files := make([]PackageFile, 0, len(contents))
	for path, content := range contents {
		files = append(files, PackageFile{
			Path: path, SizeBytes: int64(len(content)), SHA256: sha256.Sum256(content),
		})
	}
	digest := CanonicalPackageDigest(files)
	const expected = "d37a492e077c9dbea7ad7de7de46bcf668b12ec8678dc6a569afbc7901d241b0"
	if hex.EncodeToString(digest[:]) != expected {
		t.Fatalf("canonical digest = %x, want %s", digest, expected)
	}
}

func TestParsePackageRejectsMissingOrInvalidSkillMarkdown(t *testing.T) {
	tests := []struct {
		name    string
		entries []zipEntry
	}{
		{name: "missing", entries: []zipEntry{{name: "references/example.md", content: "example"}}},
		{name: "missing frontmatter", entries: []zipEntry{{name: "SKILL.md", content: "# Instructions\n"}}},
		{name: "missing name", entries: []zipEntry{{name: "SKILL.md", content: "---\ndescription: useful\n---\n"}}},
		{name: "invalid name", entries: []zipEntry{{name: "SKILL.md", content: validSkillMarkdown("Invalid_Name")}}},
		{name: "missing description", entries: []zipEntry{{name: "SKILL.md", content: "---\nname: valid-name\n---\n"}}},
		{name: "duplicate yaml key", entries: []zipEntry{{name: "SKILL.md", content: "---\nname: valid-name\nname: other-name\ndescription: useful\n---\n"}}},
		{name: "wrapper mismatch", entries: []zipEntry{{name: "wrong-name/SKILL.md", content: validSkillMarkdown("right-name")}}},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			data := makeSkillZIP(t, test.entries)
			if _, err := ParsePackage(bytes.NewReader(data), int64(len(data)), DefaultPackageLimits()); err == nil {
				t.Fatal("invalid package was accepted")
			}
		})
	}
}

func TestParsePackageRejectsUnsafeAndConflictingPaths(t *testing.T) {
	for _, name := range []string{"/absolute.txt", "../outside.txt", "references/../SKILL.md", `references\windows.txt`, "bad\x00name", "references/bad\nname.md"} {
		t.Run(name, func(t *testing.T) {
			entries := []zipEntry{{name: "SKILL.md", content: validSkillMarkdown("valid-name")}, {name: name, content: "unsafe"}}
			if name == "bad\x00name" {
				entries[1].name = "bad" + string([]byte{0}) + "name"
			}
			data := makeSkillZIP(t, entries)
			if _, err := ParsePackage(bytes.NewReader(data), int64(len(data)), DefaultPackageLimits()); err == nil {
				t.Fatal("unsafe path was accepted")
			}
		})
	}

	// Stored file rows accept printable ASCII paths only, unique after ASCII
	// case folding; anything else must fail here with 400, not at insert.
	for name, entries := range map[string][]zipEntry{
		"non-ASCII":            {{name: "references/caf\u00e9.md", content: "one"}},
		"case duplicate":       {{name: "references/Notes.md", content: "one"}, {name: "references/notes.md", content: "two"}},
		"case parent conflict": {{name: "scripts/A", content: "file"}, {name: "scripts/a/b", content: "nested"}},
		"drive letter":         {{name: "C:/windows.txt", content: "drive"}},
	} {
		t.Run(name, func(t *testing.T) {
			data := makeSkillZIP(t, append([]zipEntry{{name: "SKILL.md", content: validSkillMarkdown("valid-name")}}, entries...))
			if _, err := ParsePackage(bytes.NewReader(data), int64(len(data)), DefaultPackageLimits()); err == nil {
				t.Fatal("path the stored file rows reject was accepted")
			}
		})
	}
	digitColon := makeSkillZIP(t, []zipEntry{
		{name: "SKILL.md", content: validSkillMarkdown("valid-name")},
		{name: "1:/notes.md", content: "not a drive"},
	})
	if _, err := ParsePackage(bytes.NewReader(digitColon), int64(len(digitColon)), DefaultPackageLimits()); err != nil {
		t.Fatalf("path the stored file rows accept was rejected: %v", err)
	}

	duplicateDirectory := makeSkillZIP(t, []zipEntry{
		{name: "SKILL.md", content: validSkillMarkdown("valid-name")},
		{name: "references/", mode: os.ModeDir | 0o755},
		{name: "references/", mode: os.ModeDir | 0o755},
	})
	if _, err := ParsePackage(bytes.NewReader(duplicateDirectory), int64(len(duplicateDirectory)), DefaultPackageLimits()); err == nil {
		t.Fatal("duplicate directory paths were accepted")
	}

	prefixCollision := makeSkillZIP(t, []zipEntry{
		{name: "SKILL.md", content: validSkillMarkdown("valid-name")},
		{name: "references", content: "file"},
		{name: "references-other", content: "intervening sort entry"},
		{name: "references/example.md", content: "nested"},
	})
	if _, err := ParsePackage(bytes.NewReader(prefixCollision), int64(len(prefixCollision)), DefaultPackageLimits()); err == nil {
		t.Fatal("file/directory prefix collision was accepted")
	}
}

func TestParsePackageRejectsExcessArchiveEntries(t *testing.T) {
	entries := []zipEntry{{name: "SKILL.md", content: validSkillMarkdown("valid-name")}}
	for _, name := range []string{"one/", "two/", "three/", "four/"} {
		entries = append(entries, zipEntry{name: name, mode: os.ModeDir | 0o755})
	}
	data := makeSkillZIP(t, entries)
	limits := DefaultPackageLimits()
	limits.MaxFiles = 1
	if _, err := ParsePackage(bytes.NewReader(data), int64(len(data)), limits); err == nil {
		t.Fatal("archive with excessive directory entries was accepted")
	}
}

func TestParsePackageRejectsSymlinkAndLimits(t *testing.T) {
	symlink := makeSkillZIP(t, []zipEntry{
		{name: "SKILL.md", content: validSkillMarkdown("valid-name")},
		{name: "references/link", content: "../secret", mode: os.ModeSymlink | 0o777},
	})
	if _, err := ParsePackage(bytes.NewReader(symlink), int64(len(symlink)), DefaultPackageLimits()); err == nil {
		t.Fatal("symlink was accepted")
	}

	base := []zipEntry{{name: "SKILL.md", content: validSkillMarkdown("valid-name")}, {name: "a.txt", content: "1234"}}
	for _, test := range []struct {
		name   string
		limits PackageLimits
	}{
		{name: "file count", limits: PackageLimits{MaxFiles: 1, MaxFileBytes: 1 << 20, MaxTotalBytes: 1 << 20, MaxCompressionRatio: 1000}},
		{name: "single file", limits: PackageLimits{MaxFiles: 10, MaxFileBytes: 8, MaxTotalBytes: 1 << 20, MaxCompressionRatio: 1000}},
		{name: "total size", limits: PackageLimits{MaxFiles: 10, MaxFileBytes: 1 << 20, MaxTotalBytes: 16, MaxCompressionRatio: 1000}},
	} {
		t.Run(test.name, func(t *testing.T) {
			data := makeSkillZIP(t, base)
			if _, err := ParsePackage(bytes.NewReader(data), int64(len(data)), test.limits); err == nil {
				t.Fatal("package exceeding limit was accepted")
			}
		})
	}

	bomb := makeSkillZIP(t, []zipEntry{
		{name: "SKILL.md", content: validSkillMarkdown("valid-name")},
		{name: "assets/zeros.bin", content: strings.Repeat("0", 64<<10)},
	})
	limits := DefaultPackageLimits()
	limits.MaxCompressionRatio = 2
	if _, err := ParsePackage(bytes.NewReader(bomb), int64(len(bomb)), limits); err == nil {
		t.Fatal("excessive compression ratio was accepted")
	}
}

func TestParseUploadedPackageAcceptsMarkdownAndZIP(t *testing.T) {
	markdown := []byte("---\nname: sidebar-upload\ndescription: Uploads from the Agent sidebar.\nversion: 1.2.0\n---\n\n# Instructions\n")
	parsed, err := ParseUploadedPackage(markdown, "skill.md", DefaultPackageLimits())
	if err != nil {
		t.Fatal(err)
	}
	if parsed.Name != "sidebar-upload" || OptionalFrontmatterVersion(parsed.Frontmatter.FrontmatterExtra) != "1.2.0" {
		t.Fatalf("markdown upload: %+v extra=%s", parsed.Frontmatter, parsed.Frontmatter.FrontmatterExtra)
	}
	archive := makeSkillZIP(t, []zipEntry{{name: "SKILL.md", content: string(markdown)}})
	zipped, err := ParseUploadedPackage(archive, "custom.zip", DefaultPackageLimits())
	if err != nil || zipped.Name != parsed.Name || zipped.SHA256 != parsed.SHA256 {
		t.Fatalf("zip upload: %+v %v", zipped, err)
	}
	if _, err = ParseUploadedPackage([]byte("not a skill"), "notes.txt", DefaultPackageLimits()); err == nil {
		t.Fatal("expected non-skill upload to fail")
	}
}

func makeSkillZIP(t *testing.T, entries []zipEntry) []byte {
	t.Helper()
	var output bytes.Buffer
	writer := zip.NewWriter(&output)
	for _, entry := range entries {
		header := &zip.FileHeader{Name: entry.name, Method: zip.Deflate}
		if entry.mode != 0 {
			header.SetMode(entry.mode)
		}
		part, err := writer.CreateHeader(header)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := part.Write([]byte(entry.content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return output.Bytes()
}

func validSkillMarkdown(name string) string {
	return "---\nname: " + name + "\ndescription: Reads an input Artifact and writes a deterministic result when testing TeamHub.\n---\n\n# Instructions\n"
}

func TestParsePackageFrontmatterBoundsAliasAndSizeBeforeMarshal(t *testing.T) {
	t.Run("aliased_string_expansion", func(t *testing.T) {
		var buf strings.Builder
		buf.WriteString("---\nname: alias-test\ndescription: Aliased frontmatter\n")
		buf.WriteString("blob: &b \"")
		buf.WriteString(strings.Repeat("a", 50*1024))
		buf.WriteString("\"\n")
		for i := range 600 {
			fmt.Fprintf(&buf, "r%d: *b\n", i)
		}
		for i := range 1200 {
			fmt.Fprintf(&buf, "p%d: x\n", i)
		}
		buf.WriteString("---\n# Body\n")
		content := []byte(buf.String())

		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		_, err := ParsePackageFrontmatter(content)
		runtime.ReadMemStats(&after)
		if err == nil {
			t.Fatal("oversized aliased frontmatter was accepted")
		}
		allocated := after.TotalAlloc - before.TotalAlloc
		const maxAllowedAlloc = 8 << 20
		if allocated > maxAllowedAlloc {
			t.Fatalf("frontmatter rejection allocated %d bytes (> %d limit); expansion was not bounded before serialization", allocated, maxAllowedAlloc)
		}
	})

	t.Run("oversized_plain_extra_rejected_early", func(t *testing.T) {
		rawFrontmatter := []byte("name: plain-big\ndescription: Big plain extra\nnotes: \"" + strings.Repeat("x", 2<<20) + "\"\n")
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		_, err := decodePackageFrontmatter(rawFrontmatter, true)
		runtime.ReadMemStats(&after)
		if err == nil {
			t.Fatal("oversized plain frontmatter was accepted")
		}
		allocated := after.TotalAlloc - before.TotalAlloc
		const maxAllowedAlloc = 256 << 10
		if allocated > maxAllowedAlloc {
			t.Fatalf("oversized plain frontmatter allocated %d bytes (> %d limit)", allocated, maxAllowedAlloc)
		}
	})

	t.Run("pre_marshal_json_byte_bound_catches_medium_alias_expansion", func(t *testing.T) {
		// 30 KiB anchor aliased 3 times -> 90 KiB expanded JSON: passes YAML node bounds
		// (<= 256 KiB) and value count (<= 4,096), caught deterministically by
		// validateFrontmatterJSON before json.Marshal runs.
		shared := strings.Repeat("k", 30*1024)
		extra := map[string]any{"a": shared, "b": shared, "c": shared}
		valueCount, minJSONBytes := 0, 0
		if err := validateFrontmatterJSON(extra, 0, &valueCount, &minJSONBytes); err == nil {
			t.Fatal("validateFrontmatterJSON accepted extra exceeding 64 KiB serialized JSON lower bound")
		}
	})

	t.Run("nested_alias_graph_and_cycle_rejected", func(t *testing.T) {
		cyclic := []byte("---\nname: cycle-test\ndescription: Cycle\nloop: &a\n  - *a\n---\n")
		if _, err := ParsePackageFrontmatter(cyclic); err == nil {
			t.Fatal("cyclic YAML alias was accepted")
		}
		nested := []byte("---\nname: graph-test\ndescription: Nested alias graph\n" +
			"a: &a [x, x, x, x, x, x, x, x, x, x]\n" +
			"b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]\n" +
			"c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]\n" +
			"d: &d [*c, *c, *c, *c, *c, *c, *c, *c, *c, *c]\n---\n")
		if _, err := ParsePackageFrontmatter(nested); err == nil {
			t.Fatal("exponential YAML alias graph was accepted")
		}
	})

	t.Run("duplicate_keys_fail_fast_with_bounded_error", func(t *testing.T) {
		var buf strings.Builder
		buf.WriteString("---\nname: dup-keys\ndescription: Many duplicates\n")
		for range 2000 {
			buf.WriteString("dup: 1\n")
		}
		buf.WriteString("---\n")
		_, err := ParsePackageFrontmatter([]byte(buf.String()))
		if err == nil {
			t.Fatal("duplicate YAML keys were accepted")
		}
		if len(err.Error()) > 256 {
			t.Fatalf("duplicate key error was not bounded: len=%d", len(err.Error()))
		}

		var mergeBuf strings.Builder
		mergeBuf.WriteString("---\nname: dup-merge\ndescription: Duplicate merges\nbase: &b {k: 1}\n")
		for range 200 {
			mergeBuf.WriteString("<<: *b\n")
		}
		mergeBuf.WriteString("---\n")
		_, err = ParsePackageFrontmatter([]byte(mergeBuf.String()))
		if err == nil {
			t.Fatal("duplicate merge keys were accepted")
		}
		if len(err.Error()) > 256 {
			t.Fatalf("duplicate merge error was not bounded: len=%d", len(err.Error()))
		}

		// Redefined anchors with repeated alias keys share raw (AliasNode, "k") and
		// must fail fast before yaml.v3 accumulates quadratic duplicate diagnostics.
		var aliasDup strings.Builder
		aliasDup.WriteString("---\nname: dup-alias-keys\ndescription: Redefined anchor alias keys\n")
		for i := range 200 {
			fmt.Fprintf(&aliasDup, "a%d: &k k%d\n*k: %d\n", i, i, i)
		}
		aliasDup.WriteString("---\n")
		_, err = ParsePackageFrontmatter([]byte(aliasDup.String()))
		if err == nil {
			t.Fatal("repeated redefined-anchor alias keys were accepted")
		}
		if len(err.Error()) > 256 {
			t.Fatalf("duplicate alias key error was not bounded: len=%d", len(err.Error()))
		}
	})

	t.Run("tag_directives_and_unsupported_or_normalized_keys_rejected", func(t *testing.T) {
		// %TAG directives expand tag prefixes into every tagged node during yaml.v3
		// scanning and must be rejected across BOM, CR/NEL/LS/PS line breaks, and
		// implicit subsequent document headers.
		tagSuffix := "%TAG !x! " + strings.Repeat("a", 32*1024) + "\n---\nname: tag-test\ndescription: Tag directive\nitems: [" + strings.Repeat("!x!v 1, ", 50) + "1]\n"
		for _, variant := range []struct {
			name string
			raw  string
		}{
			{name: "leading", raw: tagSuffix},
			{name: "utf8_bom", raw: "\xef\xbb\xbf" + tagSuffix},
			{name: "bare_cr", raw: "# c\r" + tagSuffix},
			{name: "unicode_nel", raw: "# c\u0085" + tagSuffix},
			{name: "unicode_ls", raw: "# c\u2028" + tagSuffix},
			{name: "unicode_ps", raw: "# c\u2029" + tagSuffix},
			{name: "implicit_doc_end", raw: "{name: sample, description: Example}\n" + tagSuffix},
		} {
			var before, after runtime.MemStats
			runtime.ReadMemStats(&before)
			_, err := decodePackageFrontmatter([]byte(variant.raw), true)
			runtime.ReadMemStats(&after)
			if err == nil {
				t.Fatalf("YAML tag directive variant %q was accepted", variant.name)
			}
			if allocated := after.TotalAlloc - before.TotalAlloc; allocated > 256<<10 {
				t.Fatalf("tag directive variant %q allocated %d bytes (> 256 KiB)", variant.name, allocated)
			}
		}
		if _, err := ParsePackageFrontmatter([]byte("---\n\xef\xbb\xbf%TAG !x! tag:example.com,2020:\n---\nname: a\ndescription: b\n---\n")); err == nil {
			t.Fatal("public frontmatter parser accepted BOM-prefixed tag directive")
		}

		// !!binary keys normalize into strings during yaml.v3 decode and could collide
		// with required fields; distinct YAML spellings that decode to the same map key
		// (such as null and ~) also collide in map[string]any.
		binaryKey := []byte("---\nname: real-name\ndescription: Binary key\n!!binary \"bmFtZQ==\": spoofed\n---\n")
		if _, err := ParsePackageFrontmatter(binaryKey); err == nil {
			t.Fatal("!!binary mapping key was accepted")
		}
		normalizedDup := []byte("---\nname: norm-dup\ndescription: Normalized null keys\nnull: first\n~: second\n---\n")
		if _, err := ParsePackageFrontmatter(normalizedDup); err == nil {
			t.Fatal("normalized duplicate scalar keys were accepted")
		}
	})

	t.Run("complex_mapping_keys_and_deep_merges_rejected_without_panic", func(t *testing.T) {
		complexMerge := []byte("---\nname: complex-key\ndescription: Complex key with merge\nbase: &b {k: 1}\n? [1, 2]\n: bad\n<<: *b\n---\n")
		if _, err := ParsePackageFrontmatter(complexMerge); err == nil {
			t.Fatal("complex sequence mapping key was accepted")
		}
		aliasedKey := []byte("---\nname: alias-key\ndescription: Aliased sequence key\nseq: &s [1, 2]\n*s: bad\n---\n")
		if _, err := ParsePackageFrontmatter(aliasedKey); err == nil {
			t.Fatal("aliased complex mapping key was accepted")
		}
		var deepMerge strings.Builder
		deepMerge.WriteString("---\nname: deep-merge\ndescription: Deep nested merges\n")
		for i := range frontmatterYAMLMaxDepth + 4 {
			deepMerge.WriteString(strings.Repeat("  ", i))
			deepMerge.WriteString("<<:\n")
		}
		deepMerge.WriteString(strings.Repeat("  ", frontmatterYAMLMaxDepth+4))
		deepMerge.WriteString("leaf: 1\n---\n")
		if _, err := ParsePackageFrontmatter([]byte(deepMerge.String())); err == nil {
			t.Fatal("overly deep nested merge keys were accepted")
		}
	})

	t.Run("max_flat_extra_keys_and_historical_comment_audit_preserved", func(t *testing.T) {
		// 4,095 flat extra keys + root extra map = 4,096 JSON values (exact limit),
		// with all 4,094 remaining values aliased so alias hops do not shrink the contract.
		var flat strings.Builder
		flat.WriteString("---\nname: flat-max\ndescription: Max flat extra keys\nk0: &z 0\n")
		for i := 1; i < frontmatterExtraMaxValues-1; i++ {
			fmt.Fprintf(&flat, "k%d: *z\n", i)
		}
		flat.WriteString("---\n")
		matter, err := ParsePackageFrontmatter([]byte(flat.String()))
		if err != nil {
			t.Fatalf("valid 4,095-key aliased frontmatter at exact value limit was rejected: %v", err)
		}
		var decoded map[string]any
		if err := json.Unmarshal(matter.FrontmatterExtra, &decoded); err != nil || len(decoded) != frontmatterExtraMaxValues-1 {
			t.Fatalf("decoded extra keys=%d err=%v want=%d", len(decoded), err, frontmatterExtraMaxValues-1)
		}
		if _, err := parsePackageFrontmatter([]byte(flat.String()), false); err != nil {
			t.Fatalf("historical sealed-package audit rejected valid 4,095-key aliased frontmatter: %v", err)
		}

		// Unquoted YAML date keys (!!timestamp) remain valid on upload and audit.
		dateKey := []byte("---\nname: date-key\ndescription: Unquoted date key\n2025-01-01: release\n---\n")
		for _, strict := range []bool{true, false} {
			parsed, err := parsePackageFrontmatter(dateKey, strict)
			if err != nil {
				t.Fatalf("unquoted date key failed (strict=%v): %v", strict, err)
			}
			var fields map[string]any
			if err := json.Unmarshal(parsed.FrontmatterExtra, &fields); err != nil || fields["2025-01-01"] != "release" {
				t.Fatalf("unexpected date key JSON (strict=%v): %s err=%v", strict, parsed.FrontmatterExtra, err)
			}
		}

		// Historical sealed-package audit (validateThinkingEffort=false) keeps
		// comment-heavy frontmatter auditable while strict upload enforces raw cap.
		commentHeavy := []byte("---\nname: comment-heavy\ndescription: Historical sealed manifest\n" +
			strings.Repeat("# comment padding line\n", 14_000) + "---\n")
		if _, err := ParsePackageFrontmatter(commentHeavy); err == nil {
			t.Fatal("strict upload accepted >256 KiB raw frontmatter")
		}
		if _, err := parsePackageFrontmatter(commentHeavy, false); err != nil {
			t.Fatalf("historical sealed-package audit rejected comment-heavy frontmatter: %v", err)
		}
	})

	t.Run("exact_extra_limit_and_valid_aliases_preserved", func(t *testing.T) {
		// Exact JSON encoding is {"a":"<N bytes>"} -> len = 8 + N.
		exactPayload := strings.Repeat("z", frontmatterExtraMaxBytes-8)
		exact := []byte("---\nname: exact-limit\ndescription: Exact boundary\na: \"" + exactPayload + "\"\n---\n" + strings.Repeat("# Body line\n", 40_000))
		matter, err := ParsePackageFrontmatter(exact)
		if err != nil {
			t.Fatalf("frontmatter at exact 64 KiB extra limit was rejected: %v", err)
		}
		if len(matter.FrontmatterExtra) != frontmatterExtraMaxBytes {
			t.Fatalf("FrontmatterExtra len=%d want=%d", len(matter.FrontmatterExtra), frontmatterExtraMaxBytes)
		}

		over := []byte("---\nname: over-limit\ndescription: Over boundary\na: \"" + exactPayload + "z\"\n---\n")
		if _, err := ParsePackageFrontmatter(over); err == nil {
			t.Fatal("frontmatter 1 byte over 64 KiB extra limit was accepted")
		}

		aliased := []byte("---\nname: valid-alias\ndescription: Small alias and merge\nbase: &b\n  k1: v1\nmerged:\n  <<: *b\n  k2: v2\ntags: &t [alpha, beta]\ntags_copy: *t\n---\n")
		matter, err = ParsePackageFrontmatter(aliased)
		if err != nil {
			t.Fatalf("valid small YAML alias/merge was rejected: %v", err)
		}
		var extra map[string]any
		if err := json.Unmarshal(matter.FrontmatterExtra, &extra); err != nil {
			t.Fatal(err)
		}
		merged, ok := extra["merged"].(map[string]any)
		if !ok || merged["k1"] != "v1" || merged["k2"] != "v2" {
			t.Fatalf("unexpected merged map: %#v", extra["merged"])
		}
		tagsCopy, ok := extra["tags_copy"].([]any)
		if !ok || len(tagsCopy) != 2 || tagsCopy[0] != "alpha" || tagsCopy[1] != "beta" {
			t.Fatalf("unexpected tags_copy: %#v", extra["tags_copy"])
		}
	})
}
