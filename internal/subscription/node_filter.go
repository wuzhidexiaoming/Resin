package subscription

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

const (
	// NodeFilterReasonExcluded indicates a node tag matched an exclude regex.
	NodeFilterReasonExcluded = "excluded"
	// NodeFilterReasonNotIncluded indicates a node tag failed to match any include regex.
	NodeFilterReasonNotIncluded = "not_included"
)

// NodeFilterRule pairs the original regex pattern with its compiled Go RE2 regexp.
type NodeFilterRule struct {
	Pattern string
	Regex   *regexp.Regexp
}

// NodeFilter is an immutable compiled include/exclude regex filter for remote subscriptions.
// Evaluation checks Include rules first (OR semantics when non-empty), then Exclude rules (OR semantics).
type NodeFilter struct {
	Include []NodeFilterRule
	Exclude []NodeFilterRule
}

// NodeFilterDecision reports the evaluation result for a single node tag.
type NodeFilterDecision struct {
	Kept        bool
	Reason      string
	MatchedRule string
}

// CompileNodeFilter validates and compiles include and exclude regex patterns.
// Empty or whitespace-only patterns are rejected to avoid accidentally matching all nodes.
func CompileNodeFilter(includePatterns, excludePatterns []string) (*NodeFilter, error) {
	includeRules, err := compileNodeFilterRules("node_include_regexes", includePatterns)
	if err != nil {
		return nil, err
	}
	excludeRules, err := compileNodeFilterRules("node_exclude_regexes", excludePatterns)
	if err != nil {
		return nil, err
	}
	return &NodeFilter{
		Include: includeRules,
		Exclude: excludeRules,
	}, nil
}

func compileNodeFilterRules(field string, patterns []string) ([]NodeFilterRule, error) {
	if len(patterns) == 0 {
		return nil, nil
	}
	rules := make([]NodeFilterRule, 0, len(patterns))
	for i, pattern := range patterns {
		if strings.TrimSpace(pattern) == "" {
			return nil, fmt.Errorf("%s[%d]: pattern must not be empty", field, i)
		}
		re, err := regexp.Compile(pattern)
		if err != nil {
			return nil, fmt.Errorf("%s[%d]: invalid regex: %v", field, i, err)
		}
		rules = append(rules, NodeFilterRule{
			Pattern: pattern,
			Regex:   re,
		})
	}
	return rules, nil
}

// Empty reports whether the filter contains no include or exclude rules.
func (f *NodeFilter) Empty() bool {
	return f == nil || (len(f.Include) == 0 && len(f.Exclude) == 0)
}

// EvaluateTag evaluates a raw node tag against the filter rules.
// Include rules run first (if non-empty, tag must match at least one).
// Exclude rules run next (any match rejects the node and records the matched pattern).
func (f *NodeFilter) EvaluateTag(tag string) NodeFilterDecision {
	if f.Empty() {
		return NodeFilterDecision{Kept: true}
	}
	if len(f.Include) > 0 {
		matched := false
		for _, rule := range f.Include {
			if rule.Regex.MatchString(tag) {
				matched = true
				break
			}
		}
		if !matched {
			return NodeFilterDecision{
				Kept:   false,
				Reason: NodeFilterReasonNotIncluded,
			}
		}
	}
	for _, rule := range f.Exclude {
		if rule.Regex.MatchString(tag) {
			return NodeFilterDecision{
				Kept:        false,
				Reason:      NodeFilterReasonExcluded,
				MatchedRule: rule.Pattern,
			}
		}
	}
	return NodeFilterDecision{Kept: true}
}

// MatchTag reports whether a raw node tag passes the filter rules.
func (f *NodeFilter) MatchTag(tag string) bool {
	return f.EvaluateTag(tag).Kept
}

// ExtractOutboundType extracts the "type" field from a sing-box outbound JSON payload.
// Returns an empty string if the payload cannot be decoded.
func ExtractOutboundType(raw json.RawMessage) string {
	var header outboundHeader
	if err := json.Unmarshal(raw, &header); err != nil {
		return ""
	}
	return header.Type
}
