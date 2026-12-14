//! Five-field civil-time cron. A gap has no matching instant. A repeated wall
//! minute belongs to the first occurrence only, including across daemon restarts.
use super::invalid;
use chrono::{DateTime, Datelike, TimeZone, Timelike};
use chrono_tz::Tz;
use plug_model::ApiError;

pub struct Cron {
    minutes: u64,
    hours: u64,
    days: u64,
    months: u64,
    weekdays: u64,
    both_restricted: bool,
    zone: Tz,
}

const MONTHS: [&str; 12] = [
    "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
];
const DAYS: [&str; 7] = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

fn field(s: &str, lo: u32, hi: u32, names: &[&str]) -> Result<u64, ApiError> {
    let number = |text: &str| {
        if let Some(index) = names.iter().position(|n| n.eq_ignore_ascii_case(text)) {
            return Ok(index as u32 + lo);
        }
        text.parse::<u32>()
            .ok()
            .filter(|n| (lo..=hi).contains(n) && text.bytes().all(|b| b.is_ascii_digit()))
            .ok_or_else(|| invalid("invalid cron field or out-of-range value"))
    };
    let mut bits = 0;
    for item in s.split(',') {
        let (range, step) = match item.split_once('/') {
            None => (item, 1),
            Some((range, step)) => (
                range,
                step.parse::<usize>()
                    .ok()
                    .filter(|n| *n > 0 && step.bytes().all(|b| b.is_ascii_digit()))
                    .ok_or_else(|| invalid("cron step must be a positive integer"))?,
            ),
        };
        let (start, end) = if range == "*" {
            (lo, hi)
        } else if let Some((a, b)) = range.split_once('-') {
            (number(a)?, number(b)?)
        } else {
            let start = number(range)?;
            (start, if item.contains('/') { hi } else { start })
        };
        if start > end {
            return Err(invalid("descending cron range"));
        }
        for n in (start..=end).step_by(step) {
            bits |= 1 << n;
        }
    }
    Ok(bits)
}

impl Cron {
    pub fn parse(cron: &str, zone: &str) -> Result<Self, ApiError> {
        if cron.len() > 512 {
            return Err(invalid("cron too long"));
        }
        let parts: Vec<_> = cron.split_whitespace().collect();
        let [m, h, d, mo, w] = parts.as_slice() else {
            return Err(invalid(
                "cron requires minute, hour, day, month and weekday",
            ));
        };
        let weekdays = field(w, 0, 7, &DAYS)?;
        Ok(Self {
            minutes: field(m, 0, 59, &[])?,
            hours: field(h, 0, 23, &[])?,
            days: field(d, 1, 31, &[])?,
            months: field(mo, 1, 12, &MONTHS)?,
            weekdays: weekdays | (weekdays >> 7),
            both_restricted: !d.starts_with('*') && !w.starts_with('*'),
            zone: zone.parse().map_err(|_| invalid("unknown IANA timezone"))?,
        })
    }

    pub fn next(&self, after: i64) -> Result<i64, ApiError> {
        let start = DateTime::from_timestamp_millis(after)
            .ok_or_else(|| invalid("invalid scheduler time"))?
            .with_timezone(&self.zone);
        let first = start.date_naive();
        let mut date = first;
        // Bound impossible dates by the Gregorian cycle. Leap days
        // intersected with stepped weekdays can be decades apart.
        for _ in 0..=146_097 {
            let day = self.days & (1 << date.day()) != 0;
            let weekday = self.weekdays & (1 << date.weekday().num_days_from_sunday()) != 0;
            let matches = if self.both_restricted {
                day || weekday
            } else {
                day && weekday
            };
            if self.months & (1 << date.month()) != 0 && matches {
                let from = if first == date { start.hour() } else { 0 };
                for hour in from..24 {
                    if self.hours & (1 << hour) == 0 {
                        continue;
                    }
                    let minute = if first == date && hour == from {
                        start.minute()
                    } else {
                        0
                    };
                    for min in minute..60 {
                        if self.minutes & (1 << min) != 0
                            && let Some(local) = date.and_hms_opt(hour, min, 0)
                            && let Some(t) = self.zone.from_local_datetime(&local).earliest()
                            && t.timestamp_millis() > after
                        {
                            return Ok(t.timestamp_millis());
                        }
                    }
                }
            }
            date = date
                .succ_opt()
                .ok_or_else(|| invalid("date out of range"))?;
        }
        Err(invalid("cron has no matching date"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn ms(s: &str) -> i64 {
        DateTime::parse_from_rfc3339(s).unwrap().timestamp_millis()
    }
    fn check(expr: &str, zone: &str, from: &str, to: &str) {
        assert_eq!(
            Cron::parse(expr, zone).unwrap().next(ms(from)).unwrap(),
            ms(to)
        );
    }
    #[test]
    fn steps_names_ranges_and_day_union() {
        check(
            "5,15-50/10 9-12 * JAN,mAr mon-Fri",
            "UTC",
            "2026-01-02T12:45:00Z",
            "2026-01-05T09:05:00Z",
        );
        check(
            "*/15 * * * 7",
            "Asia/Kathmandu",
            "2026-01-03T18:14:59Z",
            "2026-01-03T18:15:00Z",
        );
        check(
            "0 0 1 * wed",
            "UTC",
            "2026-01-01T00:00:00Z",
            "2026-01-07T00:00:00Z",
        );
        check(
            "0 0 29 2 *",
            "UTC",
            "2096-02-29T00:00:00Z",
            "2104-02-29T00:00:00Z",
        );
    }
    #[test]
    fn gap_is_skipped_and_fold_fires_only_once() {
        let zone = "America/New_York";
        check(
            "30 2 * * *",
            zone,
            "2026-03-07T07:30:00Z",
            "2026-03-09T06:30:00Z",
        );
        check(
            "30 1 * * *",
            zone,
            "2026-11-01T04:30:00Z",
            "2026-11-01T05:30:00Z",
        );
        check(
            "30 1 * * *",
            zone,
            "2026-11-01T05:30:00Z",
            "2026-11-02T06:30:00Z",
        );
        check(
            "30 1 * * *",
            zone,
            "2026-11-01T06:15:00Z",
            "2026-11-02T06:30:00Z",
        );
    }
    #[test]
    fn invalid_expressions_and_impossible_dates_are_bounded() {
        for expr in [
            "* * * *",
            "* * * * * *",
            "*/0 * * * *",
            "0 24 * * *",
            "0 5-4 * * *",
            "0, * * * *",
            "0 0 * 13 *",
            "0 0 * * 8",
        ] {
            assert!(Cron::parse(expr, "UTC").is_err(), "{expr}");
        }
        assert!(Cron::parse("* * * * *", "Mars").is_err());
        assert!(Cron::parse("0 0 31 FEB *", "UTC").unwrap().next(0).is_err());
    }
}
