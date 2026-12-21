package main

import (
	"reflect"
	"testing"
	"time"

	"github.com/Resinat/Resin/internal/config"
	"github.com/Resinat/Resin/internal/model"
	"github.com/Resinat/Resin/internal/state"
)

func TestBootstrapTopology_RestoresNodeFilters(t *testing.T) {
	stateDir, cacheDir := t.TempDir(), t.TempDir()
	engine, closer, err := state.PersistenceBootstrap(stateDir, cacheDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = closer.Close() })

	wantInclude := []string{"香港|HK", "日本|JP"}
	wantExclude := []string{"剩余流量", "到期"}
	if err := engine.UpsertSubscription(model.Subscription{
		ID:                 "filtered",
		Name:               "filtered",
		SourceType:         "remote",
		URL:                "https://example.com/sub",
		NodeIncludeRegexes: wantInclude,
		NodeExcludeRegexes: wantExclude,
		UpdateIntervalNs:   int64(time.Minute),
		Enabled:            true,
	}); err != nil {
		t.Fatal(err)
	}
	if err := closer.Close(); err != nil {
		t.Fatal(err)
	}

	restartedEngine, restartedCloser, err := state.PersistenceBootstrap(stateDir, cacheDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = restartedCloser.Close() })

	subs, pool := newBootstrapTestRuntime(config.NewDefaultRuntimeConfig())
	if err := bootstrapTopology(restartedEngine, subs, pool, newDefaultPlatformEnvConfig()); err != nil {
		t.Fatal(err)
	}
	sub := subs.Lookup("filtered")
	if sub == nil {
		t.Fatal("subscription was not restored after restart")
	}
	if !reflect.DeepEqual(sub.NodeIncludeRegexes(), wantInclude) {
		t.Fatalf("NodeIncludeRegexes = %v, want %v", sub.NodeIncludeRegexes(), wantInclude)
	}
	if !reflect.DeepEqual(sub.NodeExcludeRegexes(), wantExclude) {
		t.Fatalf("NodeExcludeRegexes = %v, want %v", sub.NodeExcludeRegexes(), wantExclude)
	}
	filter := sub.NodeFilter()
	if filter == nil || filter.Empty() {
		t.Fatal("compiled NodeFilter was not restored after restart")
	}
	if !filter.MatchTag("香港-01") || filter.MatchTag("香港-到期") || filter.MatchTag("US-01") {
		t.Fatal("restored NodeFilter did not enforce expected include/exclude rules")
	}
}
