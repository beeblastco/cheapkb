use crate::lifecycle::MAX_CLOCK_SKEW_MS;
use crate::{Row, js};
use serde_json::Value;

/// A refill of one token per hour adds one unit per millisecond, so whole tokens stay exact.
const TOKEN_UNITS: i64 = 3_600_000;

/// Takes one token, returning the tokens and lastRefill to store, or None when refused. lastRefill
/// changes only once a whole token refilled. `now_ms` is `skew_tolerant_now` of the row's.
pub fn take_token(row: &Row, now_ms: i64, max: f64, refill_per_hour: f64) -> Option<(f64, i64)> {
    let tokens = row.get("tokens").and_then(Value::as_f64)?;
    let last_refill = js::parse_date(row.get("lastRefill")?.as_str()?)?;

    take(tokens, last_refill, now_ms, max, refill_per_hour)
}

/// The time of an unfinished token stays in lastRefill, so it is neither lost nor added twice.
/// A stamp further ahead than the skew allowance is a bad clock, so it refills.
fn take(
    tokens: f64,
    last_refill: i64,
    now_ms: i64,
    max: f64,
    refill_per_hour: f64,
) -> Option<(f64, i64)> {
    let full = (max * TOKEN_UNITS as f64) as i64;
    let held = if last_refill - now_ms > MAX_CLOCK_SKEW_MS {
        full
    } else {
        let stored = (tokens * TOKEN_UNITS as f64).round() as i64;
        full.min(stored + (now_ms - last_refill) * refill_per_hour as i64)
    };
    let whole = (held / TOKEN_UNITS) as f64;
    if whole < 1.0 {
        return None;
    }
    if whole == tokens.floor() {
        return Some((tokens - 1.0, last_refill));
    }
    let unfinished_ms = held % TOKEN_UNITS / refill_per_hour as i64;

    Some((whole - 1.0, now_ms - unfinished_ms))
}

#[cfg(kani)]
mod proofs {
    use super::*;
    use crate::skew_tolerant_now;

    /// For every bucket and clock, at the largest limit in use: a pass leaves 0 to max - 1 tokens
    /// and never moves lastRefill past now, and a bucket with a whole token passes.
    #[kani::proof]
    fn never_leaves_more_than_a_full_bucket() {
        let max: f64 = 100.0;
        let tokens: f64 = kani::any_where(|tokens| (0.0..=max).contains(tokens));
        let date = |ms: &i64| (0..=8_640_000_000_000_000).contains(ms);
        let last_refill: i64 = kani::any_where(date);
        let clock_ms: i64 = kani::any_where(date);
        let now_ms = skew_tolerant_now(Some(last_refill), clock_ms);

        match take(tokens, last_refill, now_ms, max, max) {
            Some((left, last)) => {
                assert!((0.0..=max - 1.0).contains(&left));
                assert!(last <= now_ms || last == last_refill);
            }
            None => assert!(tokens < 1.0),
        }
    }
}
