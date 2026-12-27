#!/bin/bash
# Builds the program for the VMs: one file for any Linux on x86_64, which needs nothing there.
# Run it in Linux, or in Git Bash on Windows, where it goes on in WSL. It asks for no password.
#   bash build-linux.sh [WHERE]     WHERE is target/release/agent-comms-linux without it
# A board finds the file beside its own program, or where AGENT_COMMS_LINUX_PROGRAM says.
set -euo pipefail
cd "$(dirname "$0")"
to=${1:-target/release/agent-comms-linux}

if [ "$(uname -s)" != Linux ]; then
    mkdir -p "$(dirname "$to")"
    to="$(cd "$(dirname "$to")" && pwd -W)/$(basename "$to")"
    export MSYS_NO_PATHCONV=1
    linux() { wsl -e wslpath -a "$1" | tr -d '\r'; }
    exec wsl -e bash "$(linux "$(pwd -W)/build-linux.sh")" "$(linux "$to")"
fi

export PATH="$HOME/.cargo/bin:$PATH"
target=x86_64-unknown-linux-musl
folder=${AGENT_COMMS_BUILD:-$HOME/.cache/agent-comms-build}
mkdir -p "$folder" "$(dirname "$to")"
# The newest Rust with a number, because the default one can be old.
newest=$(rustup toolchain list | grep -oE '^[0-9]+\.[0-9]+(\.[0-9]+)?' | sort -V | tail -1 || true)
export RUSTUP_TOOLCHAIN=${RUSTUP_TOOLCHAIN:-${newest:-stable}}
rustup target list --installed | grep -qx "$target" || rustup target add "$target"

# SQLite and the encryption hold C. musl-gcc builds it; without that, clang does with the headers of musl.
if ! command -v musl-gcc > /dev/null; then
    command -v clang > /dev/null || { echo "Install musl-tools (sudo apt install musl-tools) or clang." >&2; exit 1; }
    headers=$folder/musl/usr/include/x86_64-linux-musl
    if [ ! -f "$headers/stdio.h" ]; then
        rm -rf "$folder/musl" "$folder/deb"
        mkdir "$folder/deb"
        (cd "$folder/deb" && apt-get download musl-dev && dpkg-deb -x musl-dev_*.deb "$folder/musl")
    fi
    export CC_x86_64_unknown_linux_musl=clang
    export CFLAGS_x86_64_unknown_linux_musl="--target=x86_64-linux-musl -nostdinc -isystem $headers -isystem $(clang -print-resource-dir)/include"
    export AR_x86_64_unknown_linux_musl=$(command -v llvm-ar || command -v ar)
    export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
    export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_RUSTFLAGS="-Clinker-flavor=ld.lld -Clink-self-contained=yes"
fi

export CARGO_TARGET_DIR=$folder/target CARGO_BUILD_JOBS=4 CARGO_PROFILE_RELEASE_STRIP=true
nice -n 19 taskset -c 0-3 cargo build --release --locked --target "$target" --bin agent-comms
# First beside it, so that a board never finds half a file.
cp "$CARGO_TARGET_DIR/$target/release/agent-comms" "$to.new"
mv -f "$to.new" "$to"
ls -l "$to"
