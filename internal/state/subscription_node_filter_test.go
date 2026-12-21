package state

import (
	"reflect"
	"testing"
	"time"

	"github.com/Resinat/Resin/internal/model"
)

func TestSubscriptionNodeFiltersMigrationAndPersistence(t *testing.T) {
	repo := newTestStateRepo(t)
	now := time.Now().UnixNano()
	sub := model.Subscription{
		ID:               "filtered-sub",
		Name:             "Filtered",
		SourceType:       "remote",
		URL:              "https://example.com/sub",
		UpdateIntervalNs: int64(time.Minute),
		Enabled:          true,
		CreatedAtNs:      now,
		UpdatedAtNs:      now,
	}
	if err := repo.UpsertSubscription(sub); err != nil {
		t.Fatal(err)
	}

	// Simulate upgrade from v12 -> v13.
	down, err := migrationsFS.ReadFile("migrations/state/000013_subscriptions_add_node_filters.down.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repo.db.Exec(string(down)); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.db.Exec("UPDATE schema_migrations SET version = 12"); err != nil {
		t.Fatal(err)
	}
	if err := MigrateStateDB(repo.db); err != nil {
		t.Fatal(err)
	}

	rows, err := repo.ListSubscriptions()
	if err != nil || len(rows) != 1 {
		t.Fatalf("ListSubscriptions after v13 upgrade: rows=%+v err=%v", rows, err)
	}
	if rows[0].NodeIncludeRegexes == nil || len(rows[0].NodeIncludeRegexes) != 0 {
		t.Fatalf("default NodeIncludeRegexes = %#v, want empty slice", rows[0].NodeIncludeRegexes)
	}
	if rows[0].NodeExcludeRegexes == nil || len(rows[0].NodeExcludeRegexes) != 0 {
		t.Fatalf("default NodeExcludeRegexes = %#v, want empty slice", rows[0].NodeExcludeRegexes)
	}

	// Round-trip include/exclude regex lists.
	sub.NodeIncludeRegexes = []string{"香港|HK", "日本|JP"}
	sub.NodeExcludeRegexes = []string{"剩余流量", "过期|到期"}
	if err := repo.UpsertSubscription(sub); err != nil {
		t.Fatalf("UpsertSubscription with node filters: %v", err)
	}
	rows, err = repo.ListSubscriptions()
	if err != nil || len(rows) != 1 {
		t.Fatalf("ListSubscriptions after save: rows=%+v err=%v", rows, err)
	}
	if !reflect.DeepEqual(rows[0].NodeIncludeRegexes, sub.NodeIncludeRegexes) {
		t.Fatalf("NodeIncludeRegexes = %v, want %v", rows[0].NodeIncludeRegexes, sub.NodeIncludeRegexes)
	}
	if !reflect.DeepEqual(rows[0].NodeExcludeRegexes, sub.NodeExcludeRegexes) {
		t.Fatalf("NodeExcludeRegexes = %v, want %v", rows[0].NodeExcludeRegexes, sub.NodeExcludeRegexes)
	}

	// Local subscriptions must reject non-empty node filters.
	localSub := model.Subscription{
		ID:                 "local-sub",
		Name:               "Local",
		SourceType:         "local",
		Content:            "vmess://example",
		UpdateIntervalNs:   int64(time.Minute),
		NodeExcludeRegexes: []string{"过期"},
		CreatedAtNs:        now,
		UpdatedAtNs:        now,
	}
	if err := repo.UpsertSubscription(localSub); err == nil {
		t.Fatal("expected local subscription with node_exclude_regexes to be rejected")
	}

	// Invalid regex must be rejected.
	badSub := sub
	badSub.ID = "bad-regex-sub"
	badSub.NodeIncludeRegexes = []string{"[invalid"}
	if err := repo.UpsertSubscription(badSub); err == nil {
		t.Fatal("expected subscription with invalid regex to be rejected")
	}

	// Empty pattern must be rejected.
	emptyPatternSub := sub
	emptyPatternSub.ID = "empty-pattern-sub"
	emptyPatternSub.NodeExcludeRegexes = []string{"   "}
	if err := repo.UpsertSubscription(emptyPatternSub); err == nil {
		t.Fatal("expected subscription with whitespace-only regex to be rejected")
	}

	// Verify down migration drops both columns cleanly.
	if _, err := repo.db.Exec(string(down)); err != nil {
		t.Fatalf("rollback v13: %v", err)
	}
	for _, col := range []string{"node_include_regexes_json", "node_exclude_regexes_json"} {
		if exists, err := hasTableColumn(repo.db, "subscriptions", col); err != nil || exists {
			t.Fatalf("rollback v13: column %s exists=%v err=%v", col, exists, err)
		}
	}
}
