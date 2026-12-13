-- Account databases are already physically partitioned. These local-only tables
-- are additive, so a previous binary can open the DB without a schema downgrade.
CREATE TABLE IF NOT EXISTS local_queue_head(
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    stamp TEXT NOT NULL,
    queue_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    head TEXT NOT NULL,
    checkpoint TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS local_queue_sources(
    source_id TEXT PRIMARY KEY,
    snapshot TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS local_queue_entries(
    position INTEGER PRIMARY KEY,
    entry_id TEXT NOT NULL UNIQUE,
    source_id TEXT REFERENCES local_queue_sources(source_id),
    source_entry TEXT NOT NULL,
    binding_version INTEGER NOT NULL,
    binding_status TEXT NOT NULL,
    row_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS local_queue_legacy(
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    saved TEXT NOT NULL
);
