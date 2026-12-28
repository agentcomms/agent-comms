#!/bin/bash
# Makes the two files that a person downloads: everything that the board needs, in one folder.
#   bash pack.sh PROGRAMS     PROGRAMS is a folder with agent-comms-windows.exe and agent-comms-linux. The files go there too.
set -euo pipefail
programs=$(cd "$1" && pwd)
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/windows" "$work/linux"
cp "$programs/agent-comms-windows.exe" "$work/windows/agent-comms.exe"
cp "$programs/agent-comms-linux" "$work/windows/agent-comms-linux"
cp "$programs/agent-comms-linux" "$work/linux/agent-comms"
cp "$programs/agent-comms-linux" "$work/linux/agent-comms-linux"
chmod 755 "$work"/*/*
both=(LICENSE README.md SECURITY.md CHANGELOG.md)
git archive --format=zip -o "$programs/agent-comms-windows.zip" --prefix=agent-comms/bin/ --add-file="$work/windows/agent-comms.exe" --add-file="$work/windows/agent-comms-linux" --prefix=agent-comms/ HEAD "${both[@]}" "Start board.cmd" "Set up VMs.cmd" vm tray
git archive --format=tar.gz -o "$programs/agent-comms-linux.tar.gz" --prefix=agent-comms/bin/ --add-file="$work/linux/agent-comms" --add-file="$work/linux/agent-comms-linux" --prefix=agent-comms/ HEAD "${both[@]}" "Set up VMs.sh"
ls -l "$programs"/agent-comms-windows.zip "$programs"/agent-comms-linux.tar.gz
