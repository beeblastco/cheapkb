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
