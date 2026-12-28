#!/bin/sh
# Prepares a Linux PC for the agents' VMs, once: a network of their own, its rules, and a disk with Ubuntu.
# With --check it only says what is there and what is missing, and changes nothing. Exit codes then: 0 ready, 1 something is missing, 2 can be prepared now.
cd "$(dirname "$0")" || exit 1
# The board as one program. Without it, Node runs the board.
program=bin/agent-comms
if [ "$1" = --check ]; then
  missing=0
  say() { if [ "$1" = 0 ]; then echo "ok       $2"; else echo "MISSING  $3"; missing=1; fi; }
  if [ -x $program ]; then say 0 "The board is one program, and needs no Node"; else node -e 'process.exit(+process.versions.node.split(".")[0] < 24 ? 1 : 0)' 2>/dev/null; say $? "Node $(node --version 2>/dev/null)" "Node 24 or newer: https://nodejs.org"; fi
  ! grep -qi microsoft /proc/version; say $? "Not WSL" "Linux of its own: this is WSL, where no VM starts. Install it on Windows instead."
  [ "$(uname -m)" = x86_64 ]; say $? "An x86_64 processor" "An x86_64 processor: this one is $(uname -m)."
  [ -e /dev/kvm ]; say $? "Virtualization is on" "Virtualization: turn on VT-x or AMD-V (SVM) in the BIOS of this PC."
  command -v virsh >/dev/null && command -v cloud-localds >/dev/null && command -v ssh-keygen >/dev/null
  say $? "KVM and libvirt" "KVM and libvirt. On Ubuntu and Debian: sudo apt install qemu-system-x86 libvirt-daemon-system libvirt-clients dnsmasq-base cloud-image-utils openssh-client"
  id -nG | grep -qw libvirt; say $? "This account may make VMs" "The group libvirt: sudo usermod -aG libvirt $(id -un), then log out and in."
  images=/var/lib/libvirt/images; [ -d $images ] || images=/var
  free=$(df -Pk $images | awk 'NR == 2 { print int($4 / 1048576) }')
  [ "$free" -ge 80 ]; say $? "$free GB free for the VMs, in /var/lib/libvirt/images" "80 GB of free disk in /var/lib/libvirt/images: there are $free GB."
  awk '/^MemTotal/ { all = $2 } /^MemAvailable/ { free = $2 } END { printf "%s Memory: %d GB, %d GB free now. 32 GB is right for a team of four. 10 GB must stay free, or no VM starts.\n", all / 1048576 < 30 ? "note    " : "ok      ", all / 1048576 + 0.5, free / 1048576 + 0.5 }' /proc/meminfo
  [ -f /var/lib/libvirt/images/agent-comms/noble-base.qcow2 ] && ready=1 || ready=0
  [ $missing = 1 ] && { echo "Something is missing. Nothing was changed."; exit 1; }
  [ $ready = 1 ] && { echo "This PC is ready. Nothing was changed."; exit 0; }
  echo "Nothing is in the way. This PC can be prepared now. Nothing was changed."
  exit 2
fi
[ -x $program ] || node -e 'process.exit(+process.versions.node.split(".")[0] < 24 ? 1 : 0)' 2>/dev/null || { echo "Install Node 24 or newer first: https://nodejs.org"; exit 1; }
if ! command -v virsh >/dev/null || ! command -v cloud-localds >/dev/null; then
  echo "First install KVM and libvirt. On Ubuntu and Debian:"
  echo "  sudo apt install qemu-system-x86 libvirt-daemon-system libvirt-clients dnsmasq-base cloud-image-utils libegl1"
  exit 1
fi
if ! id -nG | grep -qw libvirt; then
  echo "Your account may not make VMs yet. Run this, log out and in, and start this file again:"
  echo "  sudo usermod -aG libvirt $(id -un)"
  exit 1
fi
[ -x $program ] && exec $program prepare-kvm
exec node src/kvm.ts
