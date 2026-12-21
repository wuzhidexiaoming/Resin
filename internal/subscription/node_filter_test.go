package subscription

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestCompileNodeFilter_EmptyAndValidation(t *testing.T) {
	f, err := CompileNodeFilter(nil, nil)
	if err != nil {
		t.Fatalf("CompileNodeFilter(nil, nil): %v", err)
	}
	if !f.Empty() {
		t.Fatal("expected nil/nil filter to be empty")
	}
	if got := f.EvaluateTag("HK-01"); !got.Kept || got.Reason != "" || got.MatchedRule != "" {
		t.Fatalf("empty filter decision = %+v, want kept", got)
	}

	cases := []struct {
		name    string
		include []string
		exclude []string
		wantSub string
	}{
		{
			name:    "empty include pattern",
			include: []string{""},
			wantSub: "node_include_regexes[0]: pattern must not be empty",
		},
		{
			name:    "whitespace exclude pattern",
			exclude: []string{"ok", "   \t "},
			wantSub: "node_exclude_regexes[1]: pattern must not be empty",
		},
		{
			name:    "invalid include regex",
			include: []string{"[unclosed"},
			wantSub: "node_include_regexes[0]: invalid regex:",
		},
		{
			name:    "invalid exclude regex",
			exclude: []string{"foo", "(?P<bad"},
			wantSub: "node_exclude_regexes[1]: invalid regex:",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := CompileNodeFilter(tc.include, tc.exclude)
			if err == nil {
				t.Fatalf("expected error containing %q, got nil", tc.wantSub)
			}
			if !strings.Contains(err.Error(), tc.wantSub) {
				t.Fatalf("error = %q, want substring %q", err.Error(), tc.wantSub)
			}
		})
	}
}

func TestNodeFilter_EvaluateTagSemantics(t *testing.T) {
	// Exclude-only.
	excludeOnly, err := CompileNodeFilter(nil, []string{"剩余流量", "到期|过期", "(?i)expire"})
	if err != nil {
		t.Fatal(err)
	}
	if d := excludeOnly.EvaluateTag("香港 IEPL 01"); !d.Kept {
		t.Fatalf("unexpected exclude: %+v", d)
	}
	if d := excludeOnly.EvaluateTag("剩余流量：120 GB"); d.Kept || d.Reason != NodeFilterReasonExcluded || d.MatchedRule != "剩余流量" {
		t.Fatalf("decision = %+v, want excluded by 剩余流量", d)
	}
	if d := excludeOnly.EvaluateTag("EXPIRE 2027-01-01"); d.Kept || d.Reason != NodeFilterReasonExcluded || d.MatchedRule != "(?i)expire" {
		t.Fatalf("decision = %+v, want excluded by (?i)expire", d)
	}
	if !excludeOnly.MatchTag("") {
		t.Fatal("empty tag should be kept when only exclude rules exist and none match")
	}

	// Include-only.
	includeOnly, err := CompileNodeFilter([]string{"香港|HK", "日本|JP"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !includeOnly.MatchTag("HK-Node-1") || !includeOnly.MatchTag("日本 01") {
		t.Fatal("expected include match to keep HK and JP nodes")
	}
	if d := includeOnly.EvaluateTag("US-Node-1"); d.Kept || d.Reason != NodeFilterReasonNotIncluded || d.MatchedRule != "" {
		t.Fatalf("decision = %+v, want not_included", d)
	}
	if d := includeOnly.EvaluateTag(""); d.Kept || d.Reason != NodeFilterReasonNotIncluded {
		t.Fatalf("empty tag decision = %+v, want not_included", d)
	}

	// Include + Exclude: include runs first, exclude overrides include.
	both, err := CompileNodeFilter([]string{"香港|HK", "日本|JP"}, []string{"过期", "(?i)info"})
	if err != nil {
		t.Fatal(err)
	}
	if d := both.EvaluateTag("US-01"); d.Kept || d.Reason != NodeFilterReasonNotIncluded {
		t.Fatalf("US-01 decision = %+v, want not_included", d)
	}
	if d := both.EvaluateTag("香港-过期-01"); d.Kept || d.Reason != NodeFilterReasonExcluded || d.MatchedRule != "过期" {
		t.Fatalf("香港-过期-01 decision = %+v, want excluded by 过期", d)
	}
	if d := both.EvaluateTag("HK-INFO"); d.Kept || d.Reason != NodeFilterReasonExcluded || d.MatchedRule != "(?i)info" {
		t.Fatalf("HK-INFO decision = %+v, want excluded by (?i)info", d)
	}
	if d := both.EvaluateTag("香港-专线-01"); !d.Kept {
		t.Fatalf("香港-专线-01 decision = %+v, want kept", d)
	}
}

func TestExtractOutboundType(t *testing.T) {
	if got := ExtractOutboundType(json.RawMessage(`{"type":"vless","tag":"hk"}`)); got != "vless" {
		t.Fatalf("got %q, want vless", got)
	}
	if got := ExtractOutboundType(json.RawMessage(`invalid json`)); got != "" {
		t.Fatalf("got %q, want empty string", got)
	}
}

func TestSubscription_SetNodeFiltersAndFetchSnapshot(t *testing.T) {
	sub := NewSubscription("s1", "Remote", "https://example.com/sub", true, false)
	v0 := sub.ConfigVersion()

	// Empty -> empty does not bump configVersion.
	sub.SetNodeFilters(nil, nil, nil)
	if sub.ConfigVersion() != v0 {
		t.Fatalf("expected configVersion to stay %d, got %d", v0, sub.ConfigVersion())
	}
	if got := sub.NodeIncludeRegexes(); got == nil || len(got) != 0 {
		t.Fatalf("expected non-nil empty include slice, got %#v", got)
	}
	if got := sub.NodeExcludeRegexes(); got == nil || len(got) != 0 {
		t.Fatalf("expected non-nil empty exclude slice, got %#v", got)
	}

	compiled, err := CompileNodeFilter([]string{"HK"}, []string{"过期"})
	if err != nil {
		t.Fatal(err)
	}
	in := []string{"HK"}
	ex := []string{"过期"}
	sub.SetNodeFilters(in, ex, compiled)
	v1 := sub.ConfigVersion()
	if v1 != v0+1 {
		t.Fatalf("expected configVersion %d, got %d", v0+1, v1)
	}

	// Mutating caller slices must not mutate stored values.
	in[0] = "MUTATED"
	ex[0] = "MUTATED"
	if sub.NodeIncludeRegexes()[0] != "HK" || sub.NodeExcludeRegexes()[0] != "过期" {
		t.Fatal("SetNodeFilters did not defensively copy input slices")
	}

	// Setting identical patterns must not bump configVersion.
	sub.SetNodeFilters([]string{"HK"}, []string{"过期"}, compiled)
	if sub.ConfigVersion() != v1 {
		t.Fatalf("expected configVersion to stay %d, got %d", v1, sub.ConfigVersion())
	}

	// Verify FetchSnapshot captures consistent fields.
	snap := sub.FetchSnapshot()
	if snap.URL != "https://example.com/sub" || snap.SourceType != SourceTypeRemote || snap.ConfigVersion != v1 || snap.NodeFilter != compiled {
		t.Fatalf("unexpected FetchSnapshot: %+v", snap)
	}
}
