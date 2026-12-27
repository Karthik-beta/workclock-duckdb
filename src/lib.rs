// SPDX-FileCopyrightText: 2026 Karthik P
// SPDX-License-Identifier: MIT

//! Working time between two instants, as SQL functions in a `DuckDB` extension.

use std::ffi::{CStr, CString};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr;

use libduckdb_sys as ffi;

mod functions;

use functions::{business_time, business_time_add};

/// The first version in which every C API function called here is stable.
const C_API_VERSION: &str = "v1.5.6";

const VARCHAR: ffi::DUCKDB_TYPE = ffi::DUCKDB_TYPE_DUCKDB_TYPE_VARCHAR;
const INTERVAL: ffi::DUCKDB_TYPE = ffi::DUCKDB_TYPE_DUCKDB_TYPE_INTERVAL;
const ZONED: ffi::DUCKDB_TYPE = ffi::DUCKDB_TYPE_DUCKDB_TYPE_TIMESTAMP_TZ;
const NAIVE: ffi::DUCKDB_TYPE = ffi::DUCKDB_TYPE_DUCKDB_TYPE_TIMESTAMP;

/// The function that `LOAD workclock` calls.
///
/// # Safety
///
/// Only the extension loader may call this, with the arguments of its C API.
#[no_mangle]
pub unsafe extern "C" fn workclock_init_c_api(
    info: ffi::duckdb_extension_info,
    access: *const ffi::duckdb_extension_access,
) -> bool {
    match contain_panic(|| unsafe { load(info, access) }) {
        Ok(loaded) => loaded,
        Err(message) => {
            if let Some(set_error) = unsafe { (*access).set_error } {
                unsafe { set_error(info, c_string(&message).as_ptr()) };
            }
            false
        }
    }
}

/// Returns `false` if the loader has recorded the error itself.
unsafe fn load(
    info: ffi::duckdb_extension_info,
    access: *const ffi::duckdb_extension_access,
) -> Result<bool, String> {
    unsafe {
        if !ffi::duckdb_rs_extension_api_init(info, access, C_API_VERSION)? {
            return Ok(false);
        }
        let get_database = (*access)
            .get_database
            .ok_or("the loader gave no get_database function")?;
        let database = get_database(info);
        if database.is_null() {
            return Ok(false);
        }
        let mut connection = ptr::null_mut();
        if ffi::duckdb_connect(*database, &raw mut connection) != ffi::DuckDBSuccess {
            return Err("workclock could not connect to the database".into());
        }
        let registered = register_all(connection);
        ffi::duckdb_disconnect(&raw mut connection);
        registered.map(|()| true)
    }
}

unsafe fn register_all(connection: ffi::duckdb_connection) -> Result<(), String> {
    unsafe {
        register(
            connection,
            c"business_time",
            &[
                [VARCHAR, ZONED, ZONED],
                [VARCHAR, NAIVE, ZONED],
                [VARCHAR, ZONED, NAIVE],
                [VARCHAR, NAIVE, NAIVE],
            ],
            INTERVAL,
            business_time,
        )?;
        register(
            connection,
            c"business_time_add",
            &[[VARCHAR, ZONED, INTERVAL], [VARCHAR, NAIVE, INTERVAL]],
            ZONED,
            business_time_add,
        )
    }
}

unsafe fn register(
    connection: ffi::duckdb_connection,
    name: &CStr,
    overloads: &[[ffi::DUCKDB_TYPE; 3]],
    returns: ffi::DUCKDB_TYPE,
    function: unsafe extern "C" fn(
        ffi::duckdb_function_info,
        ffi::duckdb_data_chunk,
        ffi::duckdb_vector,
    ),
) -> Result<(), String> {
    unsafe {
        let mut set = ffi::duckdb_create_scalar_function_set(name.as_ptr());
        let mut state = ffi::DuckDBSuccess;
        for parameters in overloads {
            let mut overload = ffi::duckdb_create_scalar_function();
            ffi::duckdb_scalar_function_set_name(overload, name.as_ptr());
            for &parameter in parameters {
                with_type(parameter, |parameter| {
                    ffi::duckdb_scalar_function_add_parameter(overload, parameter);
                });
            }
            with_type(returns, |returns| {
                ffi::duckdb_scalar_function_set_return_type(overload, returns);
            });
            ffi::duckdb_scalar_function_set_function(overload, Some(function));
            // Without these overloads, a TIMESTAMP would be cast in the
            // session's time zone without notice.
            if parameters.contains(&NAIVE) {
                ffi::duckdb_scalar_function_set_bind(overload, Some(reject_naive));
            }
            state |= ffi::duckdb_add_scalar_function_to_set(set, overload);
            ffi::duckdb_destroy_scalar_function(&raw mut overload);
        }
        state |= ffi::duckdb_register_scalar_function_set(connection, set);
        ffi::duckdb_destroy_scalar_function_set(&raw mut set);
        if state == ffi::DuckDBSuccess {
            Ok(())
        } else {
            Err(format!("could not register {}", name.to_string_lossy()))
        }
    }
}

unsafe fn with_type(id: ffi::DUCKDB_TYPE, action: impl FnOnce(ffi::duckdb_logical_type)) {
    unsafe {
        let mut logical_type = ffi::duckdb_create_logical_type(id);
        action(logical_type);
        ffi::duckdb_destroy_logical_type(&raw mut logical_type);
    }
}

unsafe extern "C" fn reject_naive(info: ffi::duckdb_bind_info) {
    let message = c"workclock needs TIMESTAMP WITH TIME ZONE, got a type without a time zone; \
        name the zone with AT TIME ZONE";
    unsafe { ffi::duckdb_scalar_function_bind_set_error(info, message.as_ptr()) };
}

/// A panic must not cross into C, where it would end the process.
fn contain_panic<T>(run: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    catch_unwind(AssertUnwindSafe(run)).unwrap_or_else(|_| Err("workclock panicked".into()))
}

/// A message can quote a NUL from the schedule, which a C string cannot hold.
fn c_string(message: &str) -> CString {
    CString::new(message.replace('\0', "\\0")).unwrap_or_default()
}
