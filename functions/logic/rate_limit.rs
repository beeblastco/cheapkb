use crate::lifecycle::MAX_CLOCK_SKEW_MS;
use crate::{Row, js};
use serde_json::Value;

/// Refills the bucket row and takes one token, returning the tokens to store, or None when the
/// request is refused. `now_ms` is `skew_tolerant_now` of the row's lastRefill.
pub fn take_token(row: &Row, now_ms: i64, max: f64, refill_per_hour: f64) -> Option<f64> {
    let tokens = row.get("tokens").and_then(Value::as_f64)?;
    let last_refill = js::parse_date(row.get("lastRefill")?.as_str()?)?;

    take(tokens, last_refill, now_ms, max, refill_per_hour)
}

/// Keeps TypeScript's order of float operations, since the stored value is compared exactly on
/// the next write. A stamp further ahead than the skew allowance is a bad clock, so it refills.
fn take(tokens: f64, last_refill: i64, now_ms: i64, max: f64, refill_per_hour: f64) -> Option<f64> {
    let hours = if last_refill - now_ms > MAX_CLOCK_SKEW_MS {
        f64::INFINITY
    } else {
        ((now_ms - last_refill) as f64 / (1000.0 * 60.0 * 60.0)).max(0.0)
    };
    let refilled = max.min(tokens + hours * refill_per_hour);

    (refilled >= 1.0).then_some(refilled - 1.0)
}

#[cfg(kani)]
mod proofs {
    use super::*;

    /// For every stored bucket and clock, and the largest limit in use: a request that passes
    /// leaves at least 0 and at most max - 1 tokens, and a bucket with a whole token passes.
    #[kani::proof]
    fn never_leaves_more_than_a_full_bucket() {
        let max: f64 = 100.0;
        let tokens: f64 = kani::any_where(|tokens| (0.0..=max).contains(tokens));
        let date = |ms: &i64| (0..=8_640_000_000_000_000).contains(ms);
        let last_refill: i64 = kani::any_where(date);
        let now_ms: i64 = kani::any_where(date);

        match take(tokens, last_refill, now_ms, max, 100.0) {
            Some(left) => assert!((0.0..=max - 1.0).contains(&left)),
            None => assert!(tokens < 1.0),
        }
    }
}
