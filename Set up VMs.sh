#!/bin/sh
# Prepares a Linux PC for the agents' VMs, once: a network of their own, its rules, and a disk with Ubuntu.
cd "$(dirname "$0")" || exit 1
node -e 'process.exit(+process.versions.node.split(".")[0] < 24 ? 1 : 0)' 2>/dev/null || { echo "Install Node 24 or newer first: https://nodejs.org"; exit 1; }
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
exec node src/kvm.ts
