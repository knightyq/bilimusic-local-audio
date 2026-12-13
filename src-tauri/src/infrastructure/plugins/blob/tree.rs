//! A picked folder may later contain personal files. Only visit indexed
//! chunks, and never recursively delete a user-visible directory.

use super::{
    BlobError,
    params::{MAX_CHUNK_BYTES, ROOT_MARKER},
};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
};

const MARKER_BODY: &[u8] = b"BiliMusic plugin Blob storage\n";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Chunk {
    plugin: String,
    hash: String,
    length: u64,
    #[serde(skip)]
    live: bool,
}

pub(super) fn index(
    connection: &Connection,
    plugin: Option<&str>,
) -> Result<Vec<Chunk>, BlobError> {
    let mut statement = connection
        .prepare(
            "SELECT plugin_id, hash, length, refs > 0 FROM blob_chunk WHERE ?1 IS NULL OR plugin_id = ?1",
        )
        .map_err(BlobError::Database)?;
    statement
        .query_map([plugin], |row| {
            Ok(Chunk {
                plugin: row.get(0)?,
                hash: row.get(1)?,
                length: row.get(2)?,
                live: row.get(3)?,
            })
        })
        .map_err(BlobError::Database)?
        .collect::<Result<_, _>>()
        .map_err(BlobError::Database)
}

impl Chunk {
    pub(super) fn required(&self, pinned: &std::collections::HashSet<(String, String)>) -> bool {
        self.live || pinned.contains(&(self.plugin.clone(), self.hash.clone()))
    }
}

fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const REPARSE_POINT: u32 = 0x400;
        meta.file_attributes() & REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    meta.is_symlink()
}

pub(super) fn check_directory(path: &Path) -> Result<(), BlobError> {
    let meta = fs::symlink_metadata(path).map_err(|_| BlobError::Unavailable)?;
    if !meta.is_dir() || is_link(&meta) {
        return Err(BlobError::Invalid);
    }
    Ok(())
}

pub(super) fn check_root(path: &Path) -> Result<(), BlobError> {
    if !path.is_absolute()
        || path
            .components()
            .any(|part| matches!(part, std::path::Component::ParentDir))
    {
        return Err(BlobError::Invalid);
    }
    // A Windows junction can also sit above the picked directory.
    #[cfg(windows)]
    for parent in path.ancestors().skip(1) {
        check_directory(parent)?;
    }
    check_directory(path)
}

fn read_file(path: &Path, length: u64) -> Result<Vec<u8>, BlobError> {
    let metadata = fs::symlink_metadata(path).map_err(BlobError::Io)?;
    if is_link(&metadata)
        || !metadata.is_file()
        || metadata.len() != length
        || length > MAX_CHUNK_BYTES
    {
        return Err(BlobError::Invalid);
    }
    let mut bytes = Vec::with_capacity(length as usize);
    fs::File::open(path)
        .map_err(BlobError::Io)?
        .take(length + 1)
        .read_to_end(&mut bytes)
        .map_err(BlobError::Io)?;
    if bytes.len() as u64 != length {
        return Err(BlobError::Invalid);
    }
    Ok(bytes)
}

pub(super) fn owned(root: &Path) -> Result<(), BlobError> {
    check_root(root)?;
    if read_file(&root.join(ROOT_MARKER), MARKER_BODY.len() as u64)
        .map_err(|_| BlobError::Invalid)?
        != MARKER_BODY
    {
        return Err(BlobError::Invalid);
    }
    Ok(())
}

pub(super) fn mark(root: &Path) -> Result<(), BlobError> {
    check_root(root)?;
    let marker = root.join(ROOT_MARKER);
    let mut file = fs::File::create_new(marker).map_err(BlobError::Io)?;
    file.write_all(MARKER_BODY)
        .and_then(|()| file.sync_all())
        .map_err(BlobError::Io)
}

// Resolve at most the two known subdirectories. An absent picked root is
// never recreated by a writer after a drive disconnect.
pub(super) fn directory(root: &Path, plugin: &str, create: bool) -> Result<PathBuf, BlobError> {
    if plugin.is_empty()
        || plugin.len() > 128
        || plugin.starts_with('.')
        || plugin.ends_with('.')
        || !plugin
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_'))
    {
        return Err(BlobError::Invalid);
    }
    let folder = root.join(plugin);
    let chunks = folder.join("chunks");
    for path in [&folder, &chunks] {
        if create {
            match fs::create_dir(path) {
                Ok(()) => continue,
                Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
                Err(error) => return Err(BlobError::Io(error)),
            }
        }
        check_directory(path)?;
    }
    Ok(chunks)
}

pub(super) fn file(root: &Path, hash: &str) -> Result<PathBuf, BlobError> {
    if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(BlobError::Invalid);
    }
    Ok(root.join(hash))
}

pub(super) fn read(directory: &Path, hash: &str, length: u64) -> Result<Vec<u8>, BlobError> {
    // A range read already loads each touched chunk. Verify these bytes
    // once, without any second read or hashing the other chunks of the object.
    let bytes = read_file(&file(directory, hash)?, length)?;
    if crate::sync::causal::hash(&bytes) != hash {
        return Err(BlobError::Invalid);
    }
    Ok(bytes)
}

fn verified(root: &Path, chunk: &Chunk) -> Result<Vec<u8>, BlobError> {
    let directory = directory(root, &chunk.plugin, false)?;
    read(&directory, &chunk.hash, chunk.length)
}

pub(super) fn verify(root: &Path, chunks: &[Chunk]) -> Result<(), BlobError> {
    owned(root)?;
    for chunk in chunks {
        verified(root, chunk)?;
    }
    Ok(())
}

pub(super) fn copy(
    source: &Path,
    target: &Path,
    chunks: &[Chunk],
    pinned: &std::collections::HashSet<(String, String)>,
) -> Result<(u64, u64), BlobError> {
    owned(source)?;
    mark(target)?;
    let mut copied = 0u64;
    let mut count = 0;
    for chunk in chunks {
        let bytes = match verified(source, chunk) {
            Ok(bytes) => bytes,
            Err(_) if !chunk.required(pinned) => continue,
            Err(error) => return Err(error),
        };
        let destination = file(&directory(target, &chunk.plugin, true)?, &chunk.hash)?;
        let mut output = fs::File::create_new(&destination).map_err(BlobError::Io)?;
        if let Err(error) = output.write_all(&bytes).and_then(|()| output.sync_all()) {
            drop(output);
            let _ = fs::remove_file(&destination);
            return Err(BlobError::Io(error));
        }
        drop(output);
        verified(target, chunk)?;
        copied = copied.saturating_add(chunk.length);
        count += 1;
    }
    Ok((copied, count))
}

/// An unrelated, modified or linked file is never a candidate for removal.
/// Removing directories non-recursively also preserves files added after a move.
pub(super) fn remove_chunks(root: &Path, chunks: &[Chunk]) -> Result<(), BlobError> {
    let mut folders = std::collections::BTreeSet::new();
    for chunk in chunks {
        match verified(root, chunk) {
            Ok(_) => {}
            // Changed content, links and missing copies are no longer ours.
            Err(BlobError::Invalid | BlobError::Unavailable) => continue,
            Err(BlobError::Io(error)) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        }
        let folder = directory(root, &chunk.plugin, false)?;
        fs::remove_file(file(&folder, &chunk.hash)?).map_err(BlobError::Io)?;
        folders.insert(folder);
    }
    for folder in folders {
        let _ = fs::remove_dir(&folder);
        if let Some(parent) = folder.parent() {
            let _ = fs::remove_dir(parent);
        }
    }
    Ok(())
}

pub(super) fn remove_copy(root: &Path, chunks: &[Chunk]) -> Result<(), BlobError> {
    owned(root)?;
    remove_chunks(root, chunks)?;
    fs::remove_file(root.join(ROOT_MARKER)).map_err(BlobError::Io)?;
    let _ = fs::remove_dir(root);
    Ok(())
}
