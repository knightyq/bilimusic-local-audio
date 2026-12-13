import Foundation

/// Preserve the intended position when an interruption cancels an AVPlayer seek.
struct PlaybackRecovery {
    private(set) var automaticResume: AutomaticResumePolicy?
    private(set) var seekFailed = false

    mutating func prepare(policy: AutomaticResumePolicy?) {
        automaticResume = policy
        seekFailed = false
    }

    mutating func chosePosition() {
        automaticResume = nil
    }

    mutating func completedSeek(_ success: Bool) {
        seekFailed = !success
    }

    func position(current: Double, saved: Double, pending: Double?) -> Double {
        if let pending, pending.isFinite {
            return max(0, pending)
        }
        if current.isFinite, current >= 0, !seekFailed {
            return current
        }
        return saved.isFinite ? max(0, saved) : 0
    }
}
