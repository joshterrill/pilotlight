#!/usr/bin/env bash
set -Eeuo pipefail
VOLUME_ID=${1:?volume id}
MOUNT=${2:?mount point}
LABEL=${3:?label}
log() { echo "[attach-data] $*"; }

case "$VOLUME_ID" in vol-[0-9a-f]*) ;; *) echo "[attach-data] '$VOLUME_ID' is not an EBS volume ID" >&2; exit 64 ;; esac
# NVMe exposes the EBS volume ID, minus its dash, as the device serial; names like /dev/sdf do not exist there.
serial=${VOLUME_ID/-/}
device=""
# Terraform attaches the volume after the instance exists, so on first boot it may not be there yet.
for _ in $(seq 1 120); do
  for candidate in /dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_"$serial" /dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_"$serial"_1; do
    if [ -b "$candidate" ]; then device=$(readlink -f "$candidate"); break 2; fi
  done
  sleep 5
done
[ -n "$device" ] || { echo "[attach-data] volume $VOLUME_ID did not appear within 10 minutes; refusing to continue (nothing is written to the root disk)" >&2; exit 1; }

actual=$(lsblk --nodeps --noheadings --output SERIAL "$device" | tr -d '[:space:]')
[ "$actual" = "$serial" ] || { echo "[attach-data] $device has serial '$actual', expected $serial" >&2; exit 1; }

fstype=$(blkid --output value --match-tag TYPE "$device" || true)
if [ -z "$fstype" ]; then
  if [ -n "$(wipefs --no-act --output TYPE --noheadings "$device" 2>/dev/null)" ] || [ -n "$(lsblk --noheadings --output NAME "$device" | sed 1d)" ]; then
    echo "[attach-data] $device has no recognised filesystem but is not blank (signatures or partitions present); refusing to format" >&2
    exit 1
  fi
  log "$device ($VOLUME_ID) is blank: creating ext4 filesystem '$LABEL'"
  mkfs.ext4 -q -L "$LABEL" -m 0 "$device"
elif [ "$fstype" != ext4 ]; then
  echo "[attach-data] $device carries a $fstype filesystem; expected ext4. Not touching it." >&2
  exit 1
else
  log "$device ($VOLUME_ID) already has an ext4 filesystem: keeping it"
fi

uuid=$(blkid --output value --match-tag UUID "$device")
mkdir -p "$MOUNT"
# nofail: a missing volume must not block boot (services that need it declare RequiresMountsFor and fail closed).
entry="UUID=$uuid $MOUNT ext4 defaults,nofail,x-systemd.device-timeout=120s 0 2"
if ! grep -q "^UUID=$uuid " /etc/fstab; then
  sed -i "\| $MOUNT ext4 |d" /etc/fstab
  echo "$entry" >>/etc/fstab
  systemctl daemon-reload
fi
mountpoint -q "$MOUNT" || mount "$MOUNT"
mounted=$(findmnt --noheadings --output SOURCE "$MOUNT")
[ "$(readlink -f "$mounted")" = "$device" ] || { echo "[attach-data] $MOUNT is mounted from $mounted, not $device" >&2; exit 1; }
echo "$VOLUME_ID" >"$MOUNT/.lab-volume-id"
log "$MOUNT is $VOLUME_ID ($device, UUID $uuid)"
