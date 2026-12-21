ALTER TABLE subscriptions ADD COLUMN node_include_regexes_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE subscriptions ADD COLUMN node_exclude_regexes_json TEXT NOT NULL DEFAULT '[]';
