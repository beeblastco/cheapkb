use crate::lifecycle::skew_tolerant_now;
use crate::{Row, js};
use serde_json::Value;

const DAY_MS: i64 = 86_400_000;
const SECONDS_PER_MONTH: f64 = 2_592_000.0;
const STORAGE_PER_GB_MONTH: f64 = 23_000_000.0;

/// What a storage change does to the account row.
#[derive(Debug, PartialEq)]
pub enum Storage {
    /// The total no longer matches the expected one, so nothing is written.
    Unchanged,
    /// Growth would take the total past the cap, so nothing is written.
    OverCap,
    /// The new total and accrued cost. `clamped` means the total would have gone below zero.
    Write {
        bytes: f64,
        cost: f64,
        cycle_start_ms: i64,
        now_ms: i64,
        clamped: bool,
    },
}

/// Returns the billing cycle containing now_ms, from midnight UTC on the creation
/// day-of-month (29-31 clamp to month end), so each usage day is in one cycle.
pub fn current_cycle(created_at_ms: i64, now_ms: i64) -> (i64, i64) {
    let (year, month, anchor_day) = js::date_of(created_at_ms);

    let mut index = 0;
    while month_anchor(year, month + index + 1, anchor_day) <= now_ms {
        index += 1;
    }

    (
        month_anchor(year, month + index, anchor_day),
        month_anchor(year, month + index + 1, anchor_day),
    )
}

/// Adds delta bytes to the account's storage and accrues the cost of the bytes held until now.
/// A delete can outrun a reset that already removed its bytes; it settles at 0.
pub fn next_storage(
    account: &Row,
    delta: f64,
    cap: Option<f64>,
    expected: Option<f64>,
    now_ms: i64,
) -> Storage {
    let previous_update = date(account, "storageCostUpdatedAt");
    // Within the skew allowance accrued cost is never dropped.
    let now_ms = skew_tolerant_now(previous_update, now_ms);
    let (cycle_start_ms, _) = current_cycle(date(account, "createdAt").unwrap_or(now_ms), now_ms);
    let storage_bytes = number(account, "storageBytes");
    if expected.is_some_and(|bytes| bytes != storage_bytes) {
        return Storage::Unchanged;
    }
    if cap.is_some_and(|bytes| delta > 0.0 && storage_bytes + delta > bytes) {
        return Storage::OverCap;
    }

    // Cycles used to start at the account's creation time; one stored from that
    // time still counts as the current cycle, so accrued cost carries over.
    let same_day = date(account, "storageCostCycleStart")
        .is_some_and(|ms| ms.div_euclid(DAY_MS) == cycle_start_ms.div_euclid(DAY_MS));
    let (previous_cost, since) = match previous_update {
        Some(ms) if same_day && ms >= cycle_start_ms && ms <= now_ms => {
            (number(account, "storageCostNano"), ms)
        }
        _ => (0.0, cycle_start_ms),
    };

    Storage::Write {
        bytes: (storage_bytes + delta).max(0.0),
        cost: previous_cost
            + storage_cost_nano_usd(storage_bytes, (now_ms - since) as f64 / 1000.0),
        cycle_start_ms,
        now_ms,
        clamped: storage_bytes + delta < 0.0,
    }
}

pub fn storage_cost_nano_usd(bytes: f64, seconds: f64) -> f64 {
    let gb = bytes / (1024.0 * 1024.0 * 1024.0);
    let prorated = (seconds / SECONDS_PER_MONTH) * gb;

    round(prorated * STORAGE_PER_GB_MONTH)
}

fn date(row: &Row, key: &str) -> Option<i64> {
    js::parse_date(row.get(key)?.as_str()?)
}

/// Midnight UTC of the anchor day, clamped to the month's last day. Months past 12 carry over.
fn month_anchor(year: i64, month: i64, day: i64) -> i64 {
    let year = year + (month - 1).div_euclid(12);
    let month = (month - 1).rem_euclid(12) + 1;

    js::days_from_civil(year, month, day.min(js::days_in_month(year, month))) * DAY_MS
}

fn number(row: &Row, key: &str) -> f64 {
    row.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

/// JavaScript's Math.round: halves go up. Adding 0.5 first would misround 0.49999999999999994.
fn round(value: f64) -> f64 {
    let floor = value.floor();

    if value - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

#[cfg(kani)]
mod proofs {
    use super::round;

    /// For every amount a price can reach: rounding moves it by at most half a nano USD, and
    /// halves go up, as Math.round does.
    #[kani::proof]
    fn rounds_to_the_nearest_and_halves_up() {
        let value: f64 = kani::any_where(|value| (0.0..4_503_599_627_370_496.0).contains(value));
        let rounded = round(value);

        assert!(rounded - value <= 0.5 && value - rounded < 0.5);
        assert!(rounded == rounded.floor());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every anchor day in every month from 1970 to 2400, a full Gregorian period and more:
    /// anchors strictly increase, which is what the Lean proof that cycles tile time needs.
    #[test]
    fn anchors_increase_in_every_month() {
        for day in 1..=31 {
            for month in 1..=431 * 12 {
                let anchor = month_anchor(1970, month, day);
                assert!(anchor < month_anchor(1970, month + 1, day));
                let (_, _, clamped) = js::date_of(anchor);
                let last = js::date_of(month_anchor(1970, month + 1, 1) - DAY_MS).2;
                assert_eq!(clamped, day.min(last));
            }
        }
    }

    /// Counting days one by one with the Gregorian month lengths gives the same dates.
    #[test]
    fn dates_match_a_day_by_day_calendar() {
        let (mut year, mut month, mut day) = (1970, 1, 1);
        for number in 0..157_000 {
            assert_eq!(js::date_of(number * DAY_MS), (year, month, day));
            assert_eq!(js::days_from_civil(year, month, day), number);
            let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
            let length = match month {
                2 => 28 + i64::from(leap),
                4 | 6 | 9 | 11 => 30,
                _ => 31,
            };
            day += 1;
            if day > length {
                (day, month) = (1, month + 1);
            }
            if month > 12 {
                (month, year) = (1, year + 1);
            }
        }
    }
}
