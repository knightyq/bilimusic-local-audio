CREATE TABLE IF NOT EXISTS playlist_playback (
  playlist_id TEXT PRIMARY KEY,
  track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  observed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS playlist_playback_track ON playlist_playback(track_id);
