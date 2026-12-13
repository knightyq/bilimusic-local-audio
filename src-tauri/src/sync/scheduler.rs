//! Shared admission policy. Times are process-relative milliseconds, never wall-clock ordering.
use serde::{Deserialize, Serialize};

pub const SECOND: u64 = 1_000;
const MIN_GAP: u64 = 60 * SECOND;
const RESUME_GAP: u64 = 3 * 60 * SECOND;
const STATISTICS_VIEW_GAP: u64 = 5 * 60 * SECOND;
const STATISTICS_INTERVAL: u64 = 15 * 60 * SECOND;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Domain {
    Library,
    Statistics,
}
impl Domain {
    pub fn name(self) -> &'static str {
        match self {
            Self::Library => "library",
            Self::Statistics => "statistics",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub enum Hint {
    Tick,
    Data,
    Foreground,
    Online,
    Statistics,
    Configured,
}

#[derive(Default)]
struct Slot {
    last_attempt: Option<u64>,
    next_poll: u64,
    dirty_first: Option<u64>,
    dirty_last: u64,
    failures: u32,
    idle: u32,
    blocked: bool,
}
#[derive(Default, Serialize, Deserialize)]
pub struct Saved {
    pub failures: [u32; 2],
    pub retry_until: [u64; 2],
    pub blocked: [bool; 2],
    pub limited_until: u64,
}

#[derive(Default)]
pub struct Scheduler {
    scope: String,
    slots: [Slot; 2],
    retry_at: [u64; 2],
    limited_until: u64,
    bulk_checkpoint: Option<u64>,
}
fn index(d: Domain) -> usize {
    match d {
        Domain::Library => 0,
        Domain::Statistics => 1,
    }
}
pub fn now() -> u64 {
    static START: std::sync::LazyLock<std::time::Instant> =
        std::sync::LazyLock::new(std::time::Instant::now);
    START.elapsed().as_millis().min(u64::MAX as u128) as u64
}
pub fn wall() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64
}

/// Outcome of one attempted sync slot, consumed by [`Scheduler::finish`].
pub struct FinishRequest {
    pub domain: Domain,
    pub now: u64,
    pub changed: bool,
    pub failed: bool,
    pub blocked: bool,
    pub retry_after_ms: u64,
    pub random: u64,
}

impl Scheduler {
    /// Batch imports checkpoint locally immediately, and upload at most every
    /// three minutes until completion. Explicit/manual sync is unaffected.
    pub fn allow_bulk_library(&mut self, now: u64, active: bool) -> bool {
        if !active {
            self.bulk_checkpoint = None;
            return true;
        }
        let last = self.bulk_checkpoint.get_or_insert(now);
        if now.saturating_sub(*last) >= 180 * SECOND {
            *last = now;
            true
        } else {
            false
        }
    }
    pub fn scope(&self) -> &str {
        &self.scope
    }
    pub fn restore(&mut self, scope: &str, saved: Saved, now: u64, wall: u64) {
        if self.scope == scope {
            return;
        }
        *self = Self {
            scope: scope.into(),
            ..Self::default()
        };
        for i in 0..2 {
            self.slots[i].failures = saved.failures[i];
            self.slots[i].blocked = saved.blocked[i];
            self.retry_at[i] = now.saturating_add(
                saved.retry_until[i]
                    .saturating_sub(wall)
                    .min(30 * 60 * SECOND),
            );
        }
        self.limited_until = now.saturating_add(
            saved
                .limited_until
                .saturating_sub(wall)
                .min(24 * 60 * 60 * SECOND),
        );
    }
    pub fn save(&self, now: u64, wall: u64) -> Saved {
        Saved {
            failures: std::array::from_fn(|i| self.slots[i].failures),
            retry_until: std::array::from_fn(|i| {
                wall.saturating_add(self.retry_at[i].saturating_sub(now))
            }),
            blocked: std::array::from_fn(|i| self.slots[i].blocked),
            limited_until: wall.saturating_add(self.limited_until.saturating_sub(now)),
        }
    }
    pub fn hint(&mut self, hint: Hint, now: u64) {
        match hint {
            Hint::Data => {
                let s = &mut self.slots[0];
                s.dirty_first.get_or_insert(now);
                s.dirty_last = now;
            }
            Hint::Foreground | Hint::Online => {
                let library = &mut self.slots[0];
                library.next_poll = library.next_poll.min(
                    library
                        .last_attempt
                        .map_or(now, |t| t.saturating_add(RESUME_GAP)),
                );
                // Successful statistics exchanges keep their 15-minute cadence.
                // Resume/reconnect may wake a failed attempt, but never erase its backoff.
                let statistics = &mut self.slots[1];
                if statistics.last_attempt.is_none() || statistics.failures > 0 {
                    statistics.next_poll = statistics.next_poll.min(
                        statistics
                            .last_attempt
                            .map_or(now, |t| t.saturating_add(MIN_GAP)),
                    );
                }
            }
            Hint::Statistics => {
                let s = &mut self.slots[1];
                s.next_poll = s.next_poll.min(
                    s.last_attempt
                        .map_or(now, |t| t.saturating_add(STATISTICS_VIEW_GAP)),
                );
            }
            // An explicit settings action may clear auth/conflict blocking, but not a server limit.
            Hint::Configured => {
                for s in &mut self.slots {
                    s.blocked = false;
                }
            }
            Hint::Tick => {}
        }
    }
    pub fn due(&self, d: Domain, now: u64) -> bool {
        let i = index(d);
        let s = &self.slots[i];
        if s.blocked || now < self.limited_until || now < self.retry_at[i] {
            return false;
        }
        let gap = s.last_attempt.map_or(0, |t| t.saturating_add(MIN_GAP));
        let dirty = s.dirty_first.map(|first| {
            first
                .saturating_add(30 * SECOND)
                .min(s.dirty_last.saturating_add(10 * SECOND))
        });
        now >= gap && now >= dirty.map_or(s.next_poll, |t| t.min(s.next_poll))
    }
    pub fn start(&mut self, d: Domain, now: u64) {
        let s = &mut self.slots[index(d)];
        s.last_attempt = Some(now);
        s.dirty_first = None;
        // A dropped IPC/future must not cause every heartbeat to retry immediately.
        s.next_poll = now.saturating_add(MIN_GAP);
    }
    pub fn finish(&mut self, request: FinishRequest) {
        let FinishRequest {
            domain: d,
            now,
            changed,
            failed,
            blocked,
            retry_after_ms,
            random,
        } = request;
        let i = index(d);
        let s = &mut self.slots[i];
        self.limited_until = self.limited_until.max(now.saturating_add(retry_after_ms));
        s.blocked = blocked;
        if failed {
            s.failures = s.failures.saturating_add(1);
            let cap = (SECOND * (1u64 << s.failures.min(10))).min(15 * 60 * SECOND);
            self.retry_at[i] = now.saturating_add(SECOND + random % cap);
        } else {
            s.failures = 0;
            self.retry_at[i] = 0;
            s.idle = if changed { 0 } else { s.idle.saturating_add(1) };
            let interval = match d {
                Domain::Statistics => STATISTICS_INTERVAL,
                Domain::Library => (180 * SECOND * (1u64 << s.idle.min(3))).min(15 * 60 * SECOND),
            };
            // Positive jitter avoids synchronized devices polling together, without
            // shortening the minimum polling cadence.
            s.next_poll = now
                .saturating_add(interval)
                .saturating_add(random % (interval / 10 + 1));
        }
    }
    pub fn manual_allowed(&self, now: u64) -> bool {
        now >= self.limited_until
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bulk_import_coalesces_library_but_not_statistics_or_manual_sync() {
        let mut s = Scheduler::default();
        assert!(!s.allow_bulk_library(0, true));
        assert!(!s.allow_bulk_library(179_999, true));
        assert!(s.due(Domain::Statistics, 0));
        assert!(s.manual_allowed(1));
        assert!(s.allow_bulk_library(180_000, true));
        assert!(!s.allow_bulk_library(180_001, true));
        assert!(s.allow_bulk_library(181_000, false));
        assert!(!s.allow_bulk_library(182_000, true));
    }
    #[test]
    fn continuous_edits_have_a_deadline_and_inflight_edits_survive() {
        let mut s = Scheduler::default();
        s.start(Domain::Library, 0);
        s.finish(FinishRequest {
            domain: Domain::Library,
            now: 0,
            changed: false,
            failed: false,
            blocked: false,
            retry_after_ms: 0,
            random: 0,
        });
        for t in 61..91 {
            s.hint(Hint::Data, t * SECOND);
            assert!(!s.due(Domain::Library, t * SECOND));
        }
        assert!(s.due(Domain::Library, 91 * SECOND));
        s.start(Domain::Library, 91 * SECOND);
        s.hint(Hint::Data, 92 * SECOND);
        s.finish(FinishRequest {
            domain: Domain::Library,
            now: 93 * SECOND,
            changed: false,
            failed: false,
            blocked: false,
            retry_after_ms: 0,
            random: 0,
        });
        assert!(!s.due(Domain::Library, 150 * SECOND));
        assert!(s.due(Domain::Library, 151 * SECOND));
    }
    #[test]
    fn hints_cannot_bypass_backoff_or_cross_domain_server_limit() {
        let mut s = Scheduler::default();
        s.start(Domain::Statistics, 0);
        s.finish(FinishRequest {
            domain: Domain::Statistics,
            now: 0,
            changed: false,
            failed: true,
            blocked: false,
            retry_after_ms: 120 * SECOND,
            random: 4,
        });
        for hint in [
            Hint::Statistics,
            Hint::Online,
            Hint::Foreground,
            Hint::Configured,
        ] {
            s.hint(hint, SECOND);
        }
        assert!(!s.due(Domain::Statistics, 60 * SECOND));
        assert!(!s.due(Domain::Library, 60 * SECOND));
        assert!(!s.manual_allowed(60 * SECOND));
        assert!(s.manual_allowed(120 * SECOND));
        assert!(s.due(Domain::Library, 120 * SECOND));
    }
    #[test]
    fn restart_bounds_clock_jumps_and_old_account_does_not_poison_new() {
        let mut s = Scheduler::default();
        s.restore(
            "a",
            Saved {
                failures: [3, 0],
                retry_until: [u64::MAX, 0],
                ..Saved::default()
            },
            0,
            10,
        );
        assert!(!s.due(Domain::Library, 100));
        assert!(s.due(Domain::Library, 30 * 60 * SECOND));
        s.restore("b", Saved::default(), 100, 10);
        assert!(s.due(Domain::Library, 100));
    }
    #[test]
    fn successful_statistics_do_not_upload_again_on_every_foreground_event() {
        let mut s = Scheduler::default();
        s.start(Domain::Statistics, 0);
        s.finish(FinishRequest {
            domain: Domain::Statistics,
            now: 0,
            changed: false,
            failed: false,
            blocked: false,
            retry_after_ms: 0,
            random: 0,
        });
        for t in [30, 60, 90, 300, 600] {
            s.hint(Hint::Foreground, t * SECOND);
            s.hint(Hint::Online, t * SECOND);
            assert!(!s.due(Domain::Statistics, t * SECOND));
        }
        assert!(s.due(Domain::Statistics, 15 * 60 * SECOND));
        s.hint(Hint::Statistics, 60 * SECOND);
        assert!(!s.due(Domain::Statistics, 60 * SECOND));
        assert!(s.due(Domain::Statistics, 300 * SECOND));
    }
    #[test]
    fn repeated_lifecycle_hints_do_not_collapse_idle_polling_to_one_minute() {
        let mut s = Scheduler::default();
        s.start(Domain::Library, 0);
        s.finish(FinishRequest {
            domain: Domain::Library,
            now: 0,
            changed: false,
            failed: false,
            blocked: false,
            retry_after_ms: 0,
            random: 0,
        });
        for t in 1..180 {
            s.hint(Hint::Foreground, t * SECOND);
            s.hint(Hint::Online, t * SECOND);
            assert!(!s.due(Domain::Library, t * SECOND));
        }
        assert!(s.due(Domain::Library, 180 * SECOND));
        s.start(Domain::Library, 180 * SECOND);
        s.finish(FinishRequest {
            domain: Domain::Library,
            now: 180 * SECOND,
            changed: false,
            failed: false,
            blocked: false,
            retry_after_ms: 0,
            random: 0,
        });
        assert!(!s.due(Domain::Library, 899 * SECOND));
        assert!(s.due(Domain::Library, 900 * SECOND));
    }
}
