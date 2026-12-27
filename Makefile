# SPDX-FileCopyrightText: 2026 Karthik P
# SPDX-License-Identifier: MIT
#
# The targets that DuckDB's community build calls. It puts
# duckdb/extension-ci-tools in extension-ci-tools/; the README says how to do
# that by hand.

.PHONY: all configure debug release test test_debug test_release clean clean_all

all: configure release

EXTENSION_NAME=workclock

# The version of the stable C API, not of DuckDB. Keep it equal to
# C_API_VERSION in src/lib.rs.
TARGET_DUCKDB_VERSION=v1.5.6

include extension-ci-tools/makefiles/c_api_extensions/base.Makefile
include extension-ci-tools/makefiles/c_api_extensions/rust.Makefile

TARGET_INFO+=--locked

# DuckDB's workflow sets CC=cl. On Windows ARM64 that stops aws-lc-sys, a build
# dependency of libduckdb-sys, from choosing the clang-cl it needs.
ifeq ($(OS),Windows_NT)
unexport CC
endif

configure: venv platform extension_version

# The library comes first: the WebAssembly link step needs it.
debug: build_extension_library_debug build_extension_with_metadata_debug
release: build_extension_library_release build_extension_with_metadata_release

test: test_release
test_debug: test_extension_debug
test_release: test_extension_release

clean: clean_build clean_rust
clean_all: clean_configure clean
