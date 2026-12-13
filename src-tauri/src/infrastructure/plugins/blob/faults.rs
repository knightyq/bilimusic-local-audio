//! Test-only fault injection and integrity sampling for the Blob matrix.
//!
//! These helpers exist only in unit-test builds. A thread-local plan makes the
//! next matching I/O point fail, so a test can cover disk-full and rename
//! failures on every platform without a privileged disk image. Each test owns
//! its thread, so one plan never leaks into another test.

use super::{BlobStorage, tree};
use std::{cell::RefCell, collections::VecDeque, io::ErrorKind};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Point {
    /// Writing the temporary chunk file fails before it is renamed.
    ChunkWrite,
    /// The chunk body was written, but renaming it into place fails.
    ChunkRename,
    /// Appending one block to an unfinished upload fails.
    UploadWrite,
}

thread_local! {
    static PLAN: RefCell<VecDeque<(Point, ErrorKind)>> = const { RefCell::new(VecDeque::new()) };
}

/// Makes the next occurrence of `point` return an I/O error of `kind`.
pub(super) fn fail_next(point: Point, kind: ErrorKind) {
    PLAN.with(|plan| plan.borrow_mut().push_back((point, kind)));
}

/// Returns the injected I/O error when the next planned point matches. Call
/// sites turn it into `BlobError::Io`, or feed it into a real I/O result so
/// cleanup code still runs on failure.
pub(super) fn fail_point(point: Point) -> std::io::Result<()> {
    let planned = PLAN.with(|plan| {
        let mut plan = plan.borrow_mut();
        match plan.front() {
            Some((next, _)) if *next == point => plan.pop_front(),
            _ => None,
        }
    });
    match planned {
        Some((_, kind)) => Err(std::io::Error::from(kind)),
        None => Ok(()),
    }
}

/// Leave a real prefix on disk before simulating a failed write.
pub(super) fn short_write(
    point: Point,
    file: &mut impl std::io::Write,
    bytes: &[u8],
) -> std::io::Result<()> {
    if let Err(error) = fail_point(point) {
        file.write_all(&bytes[..bytes.len() / 2])?;
        return Err(error);
    }
    Ok(())
}

/// Positions BLOB-15 accepts for the 1% integrity sample: one chunk per 100,
/// at least one, at most 100, evenly spread across the indexed list.
pub(super) fn sample_indexes(total: usize) -> Vec<usize> {
    if total == 0 {
        return Vec::new();
    }
    let count = total.div_ceil(100).clamp(1, 100).min(total);
    (0..count).map(|index| index * total / count).collect()
}

/// Hashes the sampled chunks instead of trusting the metadata. A fault run
/// with many chunks stays bounded while still reading real files.
pub(super) fn verify_sample(storage: &BlobStorage, plugin: &str) {
    let chunks =
        tree::index(&storage.open().expect("blob index"), Some(plugin)).expect("sample chunk list");
    let sample: Vec<_> = sample_indexes(chunks.len())
        .into_iter()
        .map(|index| chunks[index].clone())
        .collect();
    if !sample.is_empty() {
        tree::verify(&storage.data_root(), &sample).expect("sampled chunks verify");
    }
}

#[cfg(test)]
mod tests {
    use super::sample_indexes;

    #[test]
    fn the_sample_is_one_percent_capped_at_one_hundred() {
        assert!(sample_indexes(0).is_empty());
        assert_eq!(sample_indexes(50), vec![0]);
        assert_eq!(sample_indexes(1_000).len(), 10);
        assert_eq!(sample_indexes(20_000).len(), 100);
        let sample = sample_indexes(10_000);
        assert_eq!(sample.len(), 100);
        assert_eq!(sample.first(), Some(&0));
        assert!(*sample.last().unwrap() < 10_000);
        assert!(sample.windows(2).all(|pair| pair[0] < pair[1]));
    }
}
