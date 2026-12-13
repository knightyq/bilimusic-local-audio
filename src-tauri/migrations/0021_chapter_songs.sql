CREATE TABLE IF NOT EXISTS chapter_songs (
    bvid TEXT NOT NULL,
    cid INTEGER NOT NULL,
    register_json TEXT NOT NULL,
    PRIMARY KEY (bvid, cid)
);
