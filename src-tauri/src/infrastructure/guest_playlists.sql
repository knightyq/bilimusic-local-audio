-- The guest database remains intact. The destination records imports so
-- signing in again cannot restore songs or playlists deleted in that account.
CREATE TEMP TABLE guest_playlist_ids (id TEXT PRIMARY KEY);
INSERT INTO guest_playlist_ids
SELECT id FROM guest.playlists p
WHERE NOT EXISTS(SELECT 1 FROM main.sync_info WHERE key='guest-playlist-import:' || p.id);

CREATE TEMP TABLE guest_favorite_ids (id TEXT PRIMARY KEY);
INSERT INTO guest_favorite_ids
SELECT track_id FROM guest.favorites f
WHERE NOT EXISTS(SELECT 1 FROM main.sync_info WHERE key='guest-favorite-import:' || f.track_id);

CREATE TEMP TABLE guest_track_ids (id TEXT PRIMARY KEY);
INSERT INTO guest_track_ids
SELECT track_id FROM guest.playlist_items pi JOIN guest_playlist_ids p ON p.id=pi.playlist_id
UNION SELECT id FROM guest_favorite_ids;

INSERT INTO main.source_items(id,provider,bvid,aid,cid,page,uploader_id,uploader_name,source_title,created_at,updated_at)
SELECT DISTINCT s.id,s.provider,s.bvid,s.aid,s.cid,s.page,s.uploader_id,s.uploader_name,s.source_title,s.created_at,s.updated_at
FROM guest.source_items s JOIN guest.tracks t ON t.source_item_id=s.id JOIN guest_track_ids pending ON pending.id=t.id
WHERE 1
ON CONFLICT DO NOTHING;

INSERT INTO main.tracks(id,source_item_id,title,artist,album,cover_url,duration_seconds,created_at,updated_at)
SELECT t.id,destination.id,t.title,t.artist,t.album,t.cover_url,t.duration_seconds,t.created_at,t.updated_at
FROM guest_track_ids pending JOIN guest.tracks t ON t.id=pending.id
JOIN guest.source_items s ON s.id=t.source_item_id
JOIN main.source_items destination ON destination.provider=s.provider AND destination.bvid=s.bvid AND destination.cid=s.cid
WHERE 1
ON CONFLICT DO NOTHING;

CREATE TEMP TABLE guest_track_map (guest_id TEXT PRIMARY KEY, track_id TEXT NOT NULL);
INSERT INTO guest_track_map
SELECT t.id,dest_track.id
FROM guest_track_ids pending JOIN guest.tracks t ON t.id=pending.id
JOIN guest.source_items s ON s.id=t.source_item_id
JOIN main.source_items destination ON destination.provider=s.provider AND destination.bvid=s.bvid AND destination.cid=s.cid
JOIN main.tracks dest_track ON dest_track.source_item_id=destination.id;

INSERT INTO main.local_audio(track_id,path)
SELECT m.track_id,a.path FROM guest.local_audio a JOIN guest_track_map m ON m.guest_id=a.track_id
WHERE 1
ON CONFLICT DO NOTHING;

INSERT INTO main.metadata_overrides(track_id,title,artist,album,cover_url,updated_at,source)
SELECT m.track_id,o.title,o.artist,o.album,o.cover_url,o.updated_at,o.source
FROM guest.metadata_overrides o JOIN guest_track_map m ON m.guest_id=o.track_id
WHERE 1
ON CONFLICT(track_id) DO NOTHING;

INSERT INTO main.playlists(id,name,description,cover_url,created_at,updated_at)
SELECT p.id,p.name,p.description,p.cover_url,p.created_at,p.updated_at
FROM guest.playlists p JOIN guest_playlist_ids pending ON pending.id=p.id
WHERE 1
ON CONFLICT(id) DO NOTHING;

WITH pending AS (
    SELECT pi.playlist_id,m.track_id,pi.position,pi.created_at
    FROM guest.playlist_items pi
    JOIN guest_playlist_ids p ON p.id=pi.playlist_id
    JOIN guest_track_map m ON m.guest_id=pi.track_id
    WHERE NOT EXISTS(
        SELECT 1 FROM main.playlist_items d WHERE d.playlist_id=pi.playlist_id AND d.track_id=m.track_id
    )
), offsets AS (
    SELECT playlist_id, MAX(position)+1 AS next_position FROM main.playlist_items
    WHERE playlist_id IN (SELECT id FROM guest_playlist_ids)
    GROUP BY playlist_id
)
INSERT INTO main.playlist_items(playlist_id,track_id,position,created_at)
SELECT p.playlist_id,p.track_id,
    COALESCE(o.next_position + ROW_NUMBER() OVER (PARTITION BY p.playlist_id ORDER BY p.position,p.created_at DESC,p.track_id) - 1,p.position),
    p.created_at
FROM pending p LEFT JOIN offsets o ON o.playlist_id=p.playlist_id
WHERE 1
ON CONFLICT(playlist_id,track_id) DO NOTHING;

INSERT INTO main.imported_entries(entry_id,playlist_id,register,local_revision)
SELECT e.entry_id,e.playlist_id,e.register,e.local_revision
FROM guest.imported_entries e JOIN guest_playlist_ids p ON p.id=e.playlist_id
WHERE 1
ON CONFLICT(entry_id) DO NOTHING;

INSERT INTO main.imported_entry_owned(playlist_id,track_id)
SELECT o.playlist_id,m.track_id FROM guest.imported_entry_owned o
JOIN guest_playlist_ids p ON p.id=o.playlist_id JOIN guest_track_map m ON m.guest_id=o.track_id
WHERE 1
ON CONFLICT DO NOTHING;

INSERT INTO main.sync_info(key,value)
SELECT i.key,i.value FROM guest.sync_info i JOIN guest_playlist_ids p ON i.key='import-playlist-order:' || p.id
WHERE 1
ON CONFLICT(key) DO NOTHING;

INSERT INTO main.favorites(track_id,created_at)
SELECT m.track_id,f.created_at FROM guest.favorites f
JOIN guest_favorite_ids pending ON pending.id=f.track_id JOIN guest_track_map m ON m.guest_id=f.track_id
WHERE 1
ON CONFLICT(track_id) DO NOTHING;

INSERT INTO main.sync_info(key,value)
SELECT 'guest-playlist-import:' || id,'1' FROM guest_playlist_ids
UNION ALL
SELECT 'guest-favorite-import:' || guest_id,'1' FROM guest_track_map WHERE guest_id IN (SELECT id FROM guest_favorite_ids);

DROP TABLE guest_track_map;
DROP TABLE guest_track_ids;
DROP TABLE guest_favorite_ids;
DROP TABLE guest_playlist_ids;
