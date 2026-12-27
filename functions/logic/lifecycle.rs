use crate::{Row, js};
use serde_json::Value;

const IN_FLIGHT_WINDOW_MS: i64 = 60 * 60 * 1000;
const LATE_REPLACEMENT_GRACE_MS: i64 = 15 * 60 * 1000;
pub(crate) const MAX_CLOCK_SKEW_MS: i64 = 60 * 1000;
const REPLACEMENT_TTL_MS: i64 = 15 * 60 * 1000;

/// Whether a document counts against the in-flight limit: a pending replacement until it can
/// no longer land, UPLOADED for 15 minutes and other unsettled statuses for an hour.
pub fn is_document_in_flight(item: &Row, now_ms: i64) -> bool {
    let date = |key| {
        item.get(key)
            .and_then(Value::as_str)
            .and_then(js::parse_date)
    };

    in_flight(
        item.get("status").and_then(Value::as_str).unwrap_or(""),
        date("updatedAt"),
        date("replacementExpiresAt"),
        now_ms,
    )
}

/// Returns now, or the last write's time when this clock trails it by at most the skew
/// allowance. Used where a row's time must not move back.
pub fn skew_tolerant_now(last_write: Option<i64>, now_ms: i64) -> i64 {
    match last_write {
        Some(last) if last > now_ms && last - now_ms <= MAX_CLOCK_SKEW_MS => last,
        _ => now_ms,
    }
}

fn in_flight(
    status: &str,
    updated_at: Option<i64>,
    replacement_expires_at: Option<i64>,
    now_ms: i64,
) -> bool {
    if replacement_expires_at.is_some_and(|end| end + LATE_REPLACEMENT_GRACE_MS > now_ms) {
        return true;
    }
    if matches!(status, "DELETING" | "EMBEDDED" | "FAILED" | "UPDATING") {
        return false;
    }
    let window_ms = if status == "UPLOADED" {
        REPLACEMENT_TTL_MS
    } else {
        IN_FLIGHT_WINDOW_MS
    };

    updated_at.is_some_and(|updated| now_ms - updated < window_ms)
}

#[cfg(kani)]
mod proofs {
    use super::*;

    const STATUSES: [&str; 11] = [
        "UPLOADED",
        "QUEUED",
        "PARSING",
        "PARSED",
        "CHUNKING",
        "CHUNKED",
        "EMBEDDING",
        "EMBEDDED",
        "UPDATING",
        "DELETING",
        "FAILED",
    ];

    /// For every status and every date js::parse_date can return: a document that counts now
    /// counted at every earlier time, and one that is settled counts only for a replacement.
    #[kani::proof]
    #[kani::unwind(12)]
    fn counts_until_its_window_ends() {
        let status = STATUSES[kani::any_where::<usize, _>(|at| *at < STATUSES.len())];
        let updated_at = any_date();
        let expires_at = any_date();
        let now_ms = any_date().unwrap_or(0);
        let earlier: i64 = any_date().unwrap_or(0);
        kani::assume(earlier <= now_ms);

        if in_flight(status, updated_at, expires_at, now_ms) {
            assert!(in_flight(status, updated_at, expires_at, earlier));
            if matches!(status, "DELETING" | "EMBEDDED" | "FAILED" | "UPDATING") {
                assert!(now_ms < expires_at.unwrap() + LATE_REPLACEMENT_GRACE_MS);
            }
        }
    }

    /// For every date: the clock never moves back past a write within the allowance, and never
    /// moves ahead by more than it.
    #[kani::proof]
    fn follows_the_last_write_within_the_allowance() {
        let last = any_date();
        let clock = any_date().unwrap_or(0);
        let now = skew_tolerant_now(last, clock);

        assert!(now >= clock && now - clock <= MAX_CLOCK_SKEW_MS);
        if let Some(last) = last {
            assert!(last <= now || last - clock > MAX_CLOCK_SKEW_MS);
        }
    }

    fn any_date() -> Option<i64> {
        let max = 8_640_000_000_000_000;
        kani::any::<Option<i64>>().filter(|ms| (-max..=max).contains(ms))
    }
}
