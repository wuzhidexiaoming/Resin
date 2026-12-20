CREATE TABLE IF NOT EXISTS ip_quality_cache (
	egress_ip    TEXT PRIMARY KEY,
	report_json  TEXT NOT NULL,
	probed_at_ns INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ip_quality_cache_probed_at ON ip_quality_cache(probed_at_ns);
