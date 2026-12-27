//! When a snoozed thread comes back.

use std::sync::LazyLock;

use jiff::civil::{Date, Time, Weekday};
use jiff::tz::{Disambiguation, Offset, TimeZone};
use jiff::{Timestamp, ToSpan, ZonedDateTime};
use regex::Regex;
use serde_json::Value;

use crate::model::Json;

#[derive(uniffi::Record, Clone, Copy, Debug, PartialEq, Eq)]
pub struct SnoozePreset {
    pub until_ms: i64,
    /// Set for "after …"; None for a time of day.
    pub after_minutes: Option<i64>,
}

const MINUTE: i64 = 60_000;
const MAX_MINUTES: i64 = 43_200;

/// `GMT+05:30`, as platforms name a zone without rules.
fn fixed_zone(name: &str) -> Option<TimeZone> {
    let offset = ["GMT", "UTC", "UT"]
        .iter()
        .find_map(|p| name.strip_prefix(p))
        .unwrap_or(name);
    let (sign, clock) = match offset.split_at_checked(1)? {
        ("+", clock) => (1, clock),
        ("-", clock) => (-1, clock),
        _ => return None,
    };
    let (hours, minutes) = clock.split_once(':').unwrap_or((clock, "0"));
    let (hours, minutes): (i32, i32) = (hours.parse().ok()?, minutes.parse().ok()?);
    let offset = Offset::from_seconds(sign * (hours * 60 + minutes) * 60).ok()?;
    Some(TimeZone::fixed(offset))
}

fn at(ms: i64, zone: &str) -> ZonedDateTime {
    let zone = TimeZone::get(zone)
        .ok()
        .or_else(|| fixed_zone(zone))
        .unwrap_or(TimeZone::UTC);
    Timestamp::from_millisecond(ms)
        .unwrap_or_default()
        .to_zoned_datetime(zone)
}

static DIGIT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\d\z").unwrap());

/// `٠٩` as `09`: the digits of every script come in runs of ten.
fn ascii_digits(text: &str) -> String {
    let is_digit =
        |c: u32| char::from_u32(c).is_some_and(|c| DIGIT.is_match(c.encode_utf8(&mut [0; 4])));
    let ascii = |c: char| match u32::from(c) {
        n if c.is_ascii() || !is_digit(n) => c,
        n => {
            let before = (1..=n).take_while(|back| is_digit(n - back)).count() as u32;
            char::from_digit(before % 10, 10).unwrap_or(c)
        }
    };
    text.chars().map(ascii).collect()
}

fn parse_clock(text: &str) -> Option<Time> {
    let text = ascii_digits(text);
    let (hours, minutes) = text.split_once(':')?;
    Time::new(hours.parse().ok()?, minutes.parse().ok()?, 0, 0).ok()
}

/// A time that the clocks skip moves forward; one that occurs twice is the first.
fn local_ms(date: Date, time: Time, zone: &TimeZone, pick: Disambiguation) -> Option<i64> {
    let ambiguous = zone.to_ambiguous_zoned_datetime(date.to_datetime(time));
    Some(
        ambiguous
            .disambiguate(pick)
            .ok()?
            .timestamp()
            .as_millisecond(),
    )
}

fn weekday(day: &str) -> Weekday {
    let number = ascii_digits(day).parse::<i32>().ok();
    match (day, number) {
        ("sunday", _) | (_, Some(0)) => Weekday::Sunday,
        ("tuesday", _) | (_, Some(2)) => Weekday::Tuesday,
        ("wednesday", _) | (_, Some(3)) => Weekday::Wednesday,
        ("thursday", _) | (_, Some(4)) => Weekday::Thursday,
        ("friday", _) | (_, Some(5)) => Weekday::Friday,
        ("saturday", _) | (_, Some(6)) => Weekday::Saturday,
        _ => Weekday::Monday,
    }
}

fn on_day(day: &str, time: Time, now: &ZonedDateTime) -> Option<SnoozePreset> {
    let today = now.date();
    let date = match day {
        "today" => today,
        "tomorrow" => today.tomorrow().ok()?,
        _ => {
            let ahead = today.weekday().until(weekday(day));
            today.checked_add(i64::from(ahead).days()).ok()?
        }
    };
    let ms = |date| local_ms(date, time, now.time_zone(), Disambiguation::Compatible);
    let mut until_ms = ms(date)?;
    if until_ms <= now.timestamp().as_millisecond() + 30_000 {
        match day {
            "today" => return None,
            "tomorrow" => {}
            _ => until_ms = ms(date.checked_add(1.week()).ok()?)?,
        }
    }
    Some(SnoozePreset {
        until_ms,
        after_minutes: None,
    })
}

/// An empty daemon list is intentional. A missing list uses the daemon's defaults.
pub(crate) fn snooze_presets(
    presets: Option<&Value>,
    now_ms: i64,
    zone: &str,
) -> Vec<SnoozePreset> {
    let now = at(now_ms, zone);
    let after = |minutes: i64| SnoozePreset {
        until_ms: now_ms + minutes * MINUTE,
        after_minutes: Some(minutes),
    };
    let mut options: Vec<SnoozePreset> = match presets.and_then(Value::as_array) {
        None => {
            let at = |day, hour| on_day(day, Time::constant(hour, 0, 0, 0), &now);
            [
                Some(after(60)),
                Some(after(180)),
                at("today", 18),
                at("tomorrow", 9),
                at("monday", 9),
            ]
            .into_iter()
            .flatten()
            .collect()
        }
        Some(specs) => specs
            .iter()
            .take(8)
            .filter_map(|spec| match spec.at("kind").as_str()? {
                "after" => {
                    let minutes = spec.int("minutes").filter(|m| *m != 0).unwrap_or(60);
                    Some(after(minutes.clamp(1, MAX_MINUTES)))
                }
                "at" => {
                    let time = spec.filled("time").unwrap_or_else(|| "09:00".into());
                    let day = spec
                        .text("day")
                        .map(|d| d.to_lowercase())
                        .or_else(|| spec.int("day").map(|d| d.to_string()))
                        .unwrap_or_else(|| "monday".into());
                    on_day(&day, parse_clock(&time)?, &now)
                }
                _ => None,
            })
            .collect(),
    };
    let mut minutes = std::collections::HashSet::new();
    options.retain(|o| minutes.insert(o.until_ms.div_euclid(MINUTE)));
    options.sort_by_key(|o| o.until_ms);
    options
}

/// Until when a preset picked at `now_ms` snoozes, however long ago it was offered. None when its time has passed.
#[uniffi::export]
pub fn snooze_deadline(preset: SnoozePreset, now_ms: i64) -> Option<i64> {
    match preset.after_minutes {
        Some(minutes) => Some(now_ms + minutes * MINUTE),
        None => Some(preset.until_ms).filter(|until| *until > now_ms),
    }
}

static DURATION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(\d+(?:\.\d+)?)\s*(m|min|mins|분|h|hr|hrs|시간|d|day|days|일)?\z").unwrap()
});
static CLOCK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\d{1,2}:\d{2}\z").unwrap());

/// What the user typed: a duration such as `90`, `1.5h` or `2일`, or the next `07:30`.
#[uniffi::export]
pub fn custom_snooze(text: String, now_ms: i64, zone: String) -> Option<i64> {
    let value = text.trim().to_lowercase();
    if let Some(m) = DURATION.captures(&value) {
        let n: f64 = m[1]
            .parse()
            .ok()
            .filter(|n: &f64| n.is_finite() && *n > 0.0)?;
        let minutes = n * match m.get(2).map_or("", |u| u.as_str()) {
            "d" | "day" | "days" | "일" => 1_440.0,
            "h" | "hr" | "hrs" | "시간" => 60.0,
            _ => 1.0,
        };
        return Some(now_ms + (minutes.clamp(1.0, MAX_MINUTES as f64) * MINUTE as f64) as i64);
    }
    let time = parse_clock(CLOCK.find(&value)?.as_str())?;
    let now = at(now_ms, &zone);
    let ms = |date, pick| local_ms(date, time, now.time_zone(), pick);
    let today = now.date();
    [Disambiguation::Compatible, Disambiguation::Later]
        .into_iter()
        .filter_map(|pick| ms(today, pick))
        .find(|at| *at > now_ms)
        .or_else(|| ms(today.tomorrow().ok()?, Disambiguation::Compatible))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ms(iso: &str) -> i64 {
        iso.parse::<Timestamp>().unwrap().as_millisecond()
    }
    #[test]
    fn a_preset_counts_from_when_it_is_picked() {
        let preset = |after_minutes| SnoozePreset {
            until_ms: 60_000,
            after_minutes,
        };
        assert_eq!(snooze_deadline(preset(Some(2)), 90_000), Some(210_000));
        assert_eq!(snooze_deadline(preset(None), 59_999), Some(60_000));
        assert_eq!(snooze_deadline(preset(None), 60_000), None);
    }

    fn presets(specs: Value, now: &str) -> Vec<SnoozePreset> {
        snooze_presets(Some(&specs), ms(now), "UTC")
    }

    #[test]
    fn a_weekday_that_just_passed_means_next_week() {
        let monday = json!([{"kind": "at", "day": "monday", "time": "09:00"}]);
        let until = |now| presets(monday.clone(), now)[0].until_ms;
        assert_eq!(until("2026-12-14T08:59:29Z"), ms("2026-12-14T09:00:00Z"));
        assert_eq!(until("2026-12-14T08:59:30Z"), ms("2026-12-21T09:00:00Z"));
        assert_eq!(until("2026-12-14T09:00:01Z"), ms("2026-12-21T09:00:00Z"));
    }

    #[test]
    fn a_missing_list_has_defaults_and_an_empty_one_has_none() {
        let late = ms("2026-12-14T17:59:30Z");
        let defaults = snooze_presets(None, late, "UTC");
        let after: Vec<_> = defaults.iter().filter_map(|p| p.after_minutes).collect();
        assert_eq!(after, [60, 180]);
        let has = |list: &[SnoozePreset], iso| list.iter().any(|p| p.until_ms == ms(iso));
        assert!(has(&defaults, "2026-12-15T09:00:00Z"));
        assert!(!has(&defaults, "2026-12-14T18:00:00Z"));
        assert!(has(
            &snooze_presets(None, late - 1_000, "UTC"),
            "2026-12-14T18:00:00Z"
        ));
        assert!(presets(json!([]), "2026-12-14T17:59:30Z").is_empty());
    }

    #[test]
    fn the_first_eight_presets_count_and_one_for_each_minute() {
        let mut specs = vec![
            json!({"kind": "after", "minutes": 15}),
            json!({"kind": "at", "day": "today", "time": "10:15"}),
            json!({"kind": "at", "day": 1, "time": "10:01"}),
            json!({"kind": "at", "day": "today", "time": "29:01"}),
        ];
        specs.extend((20..=24).map(|n| json!({"kind": "after", "minutes": n})));
        let now = "2026-12-14T10:00:10Z";
        let list = presets(json!(specs), now);
        assert_eq!(list[0].until_ms, ms("2026-12-14T10:01:00Z"));
        assert_eq!(list[1].until_ms, ms(now) + 15 * MINUTE);
        let after: Vec<_> = list.iter().filter_map(|p| p.after_minutes).collect();
        assert_eq!(after, [15, 20, 21, 22, 23]);
    }

    #[test]
    fn a_zone_without_rules_and_values_written_as_text_count() {
        let now = ms("2026-12-14T02:30:00Z"); // 08:00 on a Monday at +05:30.
        let at = |day: &str, zone: &str| {
            let spec = json!([{"kind": "at", "day": day, "time": "09:00"}]);
            snooze_presets(Some(&spec), now, zone)[0].until_ms
        };
        assert_eq!(at("today", "GMT+05:30"), ms("2026-12-14T03:30:00Z"));
        assert_eq!(at("02", "Asia/Kolkata"), ms("2026-12-15T03:30:00Z"));
        let after = presets(
            json!([{"kind": "after", "minutes": "15"}]),
            "2026-12-14T00:00:00Z",
        );
        assert_eq!(after[0].after_minutes, Some(15));
    }

    #[test]
    fn typed_times_follow_the_clocks_when_they_change() {
        let snooze =
            |text: &str, now: &str| custom_snooze(text.into(), ms(now), "Europe/Paris".into());
        // 29 March 2026: 02:00 becomes 03:00.
        let spring = "2026-03-29T00:50:00Z";
        assert_eq!(snooze("1.5시간", spring), Some(ms("2026-03-29T02:20:00Z")));
        assert_eq!(snooze("01:30", spring), Some(ms("2026-03-29T23:30:00Z")));
        assert_eq!(snooze("24:90", spring), None);
        assert_eq!(
            snooze("02:30", "2026-03-29T02:00:00Z"),
            Some(ms("2026-03-30T00:30:00Z"))
        );
        // 25 October 2026: 02:30 comes twice, and the first is over.
        assert_eq!(
            snooze("02:30", "2026-10-25T00:45:00Z"),
            Some(ms("2026-10-25T01:30:00Z"))
        );
        assert_eq!(snooze("soon", spring), None);
        assert_eq!(snooze("٠١:٣٠", spring), snooze("01:30", spring));
    }
}
