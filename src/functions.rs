// SPDX-FileCopyrightText: 2026 Karthik P
// SPDX-License-Identifier: MIT

use std::slice;

use jiff::{SignedDuration, Timestamp};
use libduckdb_sys as ffi;
use workclock_ffi::{parse_schedule, ParsedSchedule};

use crate::{c_string, contain_panic};

pub(crate) unsafe extern "C" fn business_time(
    info: ffi::duckdb_function_info,
    input: ffi::duckdb_data_chunk,
    output: ffi::duckdb_vector,
) {
    unsafe {
        each_row(info, input, output, |schedule, start: i64, end: i64| {
            let (start, end) = (instant(start)?, instant(end)?);
            let worked = match schedule {
                ParsedSchedule::Schedule(schedule) => schedule.between(start, end),
                ParsedSchedule::Combined(schedule) => schedule.between(start, end),
            };
            let micros = microseconds(worked.as_nanos()).ok_or_else(|| {
                format!(
                    "the working time from {start} to {end} is not a whole number of microseconds"
                )
            })?;
            Ok(ffi::duckdb_interval {
                months: 0,
                days: 0,
                micros,
            })
        });
    }
}

pub(crate) unsafe extern "C" fn business_time_add(
    info: ffi::duckdb_function_info,
    input: ffi::duckdb_data_chunk,
    output: ffi::duckdb_vector,
) {
    unsafe {
        each_row(
            info,
            input,
            output,
            |schedule, start: i64, interval: ffi::duckdb_interval| {
                if interval.months != 0 || interval.days != 0 {
                    return Err(
                        "business_time_add takes an interval of hours, minutes and seconds, \
                         without months or days"
                            .into(),
                    );
                }
                let start = instant(start)?;
                let duration = SignedDuration::from_micros(interval.micros);
                let result = match schedule {
                    ParsedSchedule::Schedule(schedule) => schedule.add(start, duration),
                    ParsedSchedule::Combined(schedule) => schedule.add(start, duration),
                }
                .map_err(|error| error.to_string())?;
                microseconds(result.as_nanosecond())
                    .ok_or_else(|| format!("{result} is not a whole number of microseconds"))
            },
        );
    }
}

/// Fills `output` from the three columns of `input`: a schedule document and
/// two values stored as `A` and `B`. A row with a NULL gives NULL.
///
/// # Safety
///
/// The arguments are those of a scalar function call whose second and third
/// parameters are stored as `A` and `B`, and whose result is stored as `R`.
unsafe fn each_row<A: Copy, B: Copy, R>(
    info: ffi::duckdb_function_info,
    input: ffi::duckdb_data_chunk,
    output: ffi::duckdb_vector,
    compute: impl Fn(&ParsedSchedule, A, B) -> Result<R, String>,
) {
    let outcome = contain_panic(|| unsafe {
        let columns = [0, 1, 2].map(|index| ffi::duckdb_data_chunk_get_vector(input, index));
        let validity = columns.map(|column| ffi::duckdb_vector_get_validity(column));
        let documents = ffi::duckdb_vector_get_data(columns[0]).cast::<ffi::duckdb_string_t>();
        let starts = ffi::duckdb_vector_get_data(columns[1]).cast::<A>();
        let others = ffi::duckdb_vector_get_data(columns[2]).cast::<B>();
        let results = ffi::duckdb_vector_get_data(output).cast::<R>();

        // A constant schedule arrives as the same text in every row.
        let mut parsed: Option<(&[u8], ParsedSchedule)> = None;
        for (row, index) in (0..ffi::duckdb_data_chunk_get_size(input)).zip(0_usize..) {
            if validity
                .iter()
                .any(|&mask| !ffi::duckdb_validity_row_is_valid(mask, row))
            {
                ffi::duckdb_vector_ensure_validity_writable(output);
                ffi::duckdb_validity_set_row_invalid(ffi::duckdb_vector_get_validity(output), row);
                continue;
            }
            let document = documents.add(index);
            let document = slice::from_raw_parts(
                ffi::duckdb_string_t_data(document).cast::<u8>(),
                ffi::duckdb_string_t_length(*document) as usize,
            );
            let schedule = match parsed.take() {
                Some((text, schedule)) if text == document => schedule,
                _ => parse_schedule(document).map_err(|error| error.to_string())?,
            };
            let result = compute(&schedule, *starts.add(index), *others.add(index))?;
            results.add(index).write(result);
            parsed = Some((document, schedule));
        }
        Ok(())
    });
    if let Err(message) = outcome {
        unsafe { ffi::duckdb_scalar_function_set_error(info, c_string(&message).as_ptr()) };
    }
}

fn instant(micros: i64) -> Result<Timestamp, String> {
    Timestamp::from_microsecond(micros).map_err(|_| {
        format!(
            "{micros} microseconds since 1970-01-01 is outside the supported range \
             -009999-01-02T01:59:59Z to 9999-12-30T22:00:00Z"
        )
    })
}

fn microseconds(nanos: i128) -> Option<i64> {
    if nanos % 1_000 != 0 {
        return None;
    }
    i64::try_from(nanos / 1_000).ok()
}
