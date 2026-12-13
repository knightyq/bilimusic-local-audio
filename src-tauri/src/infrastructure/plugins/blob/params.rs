//! Frozen Blob parameters, from `docs/PLUGIN_BLOB_STORAGE.md` and issue #126.
//!
//! Every value here is enforced by the metadata schema or the cleanup pass, so
//! the implementation contains no second copy of a limit. Changing a value
//! means changing the document, the issue and this table in the same review.
//! Parameters that only the upload, GC and migration paths can enforce
//! (upload TTL, write payload, object count, GC grace, migration headroom) are
//! added here together with the code that consumes them.

/// Largest UTF-8 encoded object key, in bytes. Longer keys are rejected with
/// `invalid_argument` before they reach SQLite.
pub(super) const MAX_KEY_BYTES: usize = 256;

/// Largest UTF-8 encoded namespace, in bytes.
pub(super) const MAX_NAMESPACE_BYTES: usize = 64;

/// Quota for a plugin that has not been granted `storage.blob`. The granted
/// tiers (50/100/200/512 MiB) are stored per plugin as a byte count; only the
/// default lives here.
pub(super) const DEFAULT_QUOTA_BYTES: u64 = 20 * 1024 * 1024;

/// Upper bound for one chunk. The final chunk of an object may be shorter; the
/// host picks the 1 MiB chunk size and the 256 KiB floor when it writes.
pub(super) const MAX_CHUNK_BYTES: u64 = 4 * 1024 * 1024;

/// Namespace the SDK uses today. The column exists so a future SDK can expose
/// named stores without a migration; plugins never choose it themselves.
pub(super) const DEFAULT_NAMESPACE: &str = "default";

/// Largest `put`/`write` payload, in bytes, and the size the host hashes into
/// one chunk. Both match `docs/PLUGIN_BLOB_STORAGE.md`.
pub(super) const MAX_WRITE_BYTES: u64 = 1024 * 1024;

/// Object ceiling per plugin. Exceeding it maps to `storage_too_large`.
pub(super) const MAX_OBJECTS: u64 = 10_000;

/// `list` page size when the plugin omits it, and the largest accepted value.
pub(super) const LIST_DEFAULT: u32 = 100;
pub(super) const LIST_MAX: u32 = 1_000;

/// Size the host hashes into one chunk when it writes an object. The last
/// chunk of an object may be shorter; the host never lets a plugin choose it.
pub(super) const CHUNK_BYTES: usize = 1024 * 1024;

/// Unfinished uploads expire after 24 h. `initialize` also drops every upload
/// row and file it finds, because an upload only lives in the process that
/// created it: there is no resume call, so a row from a previous launch can
/// never be finished.
pub(super) const UPLOAD_TTL_MS: u64 = 24 * 60 * 60 * 1000;

/// A chunk whose refcount reaches zero stays on disk for this grace window so
/// a crashed writer or a slow reader cannot observe a hole. The sweep deletes
/// it afterwards.
pub(super) const GC_GRACE_MS: u64 = 24 * 60 * 60 * 1000;

/// How often the background sweep runs while the app is open.
pub(super) const GC_INTERVAL_SECS: u64 = 60 * 60;

/// Idle lifetime of a read lease. Every `read` refreshes it; `openRead`
/// starts a new one. A lease only exists in the process that opened it, so a
/// restart simply drops it instead of leaving a stale row behind.
pub(super) const LEASE_IDLE_MS: u64 = 2 * 60 * 1000;

/// Open read leases per plugin. Older leases are evicted first once a plugin
/// reaches the ceiling, so a plugin that forgets `closeRead` cannot pin chunks
/// forever.
pub(super) const MAX_LEASES: usize = 8;

/// Largest payload one `read` returns. Matches the write payload so a plugin
/// can move one chunk per call in either direction.
pub(super) const MAX_READ_BYTES: u64 = MAX_WRITE_BYTES;

/// Quota tiers a user can grant. A stored grant is a byte count, so the host
/// accepts any value up to `MAX_QUOTA_BYTES`; the settings entry offers these
/// four presets. Plugins cannot choose a tier themselves.
pub(super) const QUOTA_TIERS: [u64; 4] = [
    50 * 1024 * 1024,
    100 * 1024 * 1024,
    200 * 1024 * 1024,
    512 * 1024 * 1024,
];

/// Largest grant the host accepts. A smaller value than `DEFAULT_QUOTA_BYTES`
/// is allowed so a user can shrink a plugin's storage.
pub(super) const MAX_QUOTA_BYTES: u64 = QUOTA_TIERS[3];

/// Extra space a root migration reserves beyond the copied bytes. The formula
/// is Frozen in `docs/PLUGIN_BLOB_STORAGE.md` (D-16): the target must hold
/// `ceil(copyBytes × 1.1) + MIGRATION_HEADROOM_BYTES` free when the copy
/// starts, so a full target disk cannot leave a half-written chunk tree.
pub(super) const MIGRATION_HEADROOM_BYTES: u64 = 256 * 1024 * 1024;

/// Audit rows are kept for seven days, but never fewer than the most recent
/// thousand entries. Both bounds come from `docs/PLUGIN_BLOB_STORAGE.md`; the
/// retention pass runs inside the transaction that writes the new row.
pub(super) const AUDIT_RETENTION_MS: u64 = 7 * 24 * 60 * 60 * 1000;
pub(super) const AUDIT_MAX_ROWS: u64 = 1_000;

/// A folder picked by the native chooser is remembered for this long. The
/// token is single-use, so an abandoned picker dialog never leaves a path
/// usable by a later request.
pub(crate) const TARGET_TOKEN_TTL_MS: u64 = 10 * 60 * 1000;

/// Marker written into every host-owned data root. Deleting an old copy after
/// a migration requires it, so a user-selected folder that merely shares a
/// path with a stale journal can never be removed.
pub(super) const ROOT_MARKER: &str = ".bilimusic-blob-root";
