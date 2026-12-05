#!/bin/bash
# EC2 user data for the Macro one-box host. Rendered by index.ts (fills in the
# __PLACEHOLDERS__). Runs once at first boot and prepares the machine; it does
# not start Macro. See aws/onebox/README.md for the steps after it.
#
#   /srv/macro              EBS data volume: Docker data, checkout and build cache, swap
#   /srv/macro/docker       Docker's data root (images, volumes: Postgres, OpenSearch, ...)
#   /nix                    Nix store on the root volume (the toolchain; reinstallable)
set -euo pipefail
exec > >(tee -a /var/log/macro-bootstrap.log) 2>&1

VOLUME_ID="__VOLUME_ID__"
SWAP_GB="__SWAP_GB__"
DATA=/srv/macro

dnf install -y docker git tmux jq xfsprogs

# --- Data volume ----------------------------------------------------------------
dev_id="nvme-Amazon_Elastic_Block_Store_${VOLUME_ID//-/}"
for _ in $(seq 1 60); do
  [ -e "/dev/disk/by-id/${dev_id}" ] && break
  sleep 5
done
DEVICE="$(readlink -f "/dev/disk/by-id/${dev_id}")"
[ -b "$DEVICE" ] || { echo "data volume ${VOLUME_ID} never attached" >&2; exit 1; }
# Format only a blank volume: never reformat existing data.
blkid "$DEVICE" >/dev/null 2>&1 || mkfs.xfs -L macro-data "$DEVICE"
mkdir -p "$DATA"
uuid="$(blkid -s UUID -o value "$DEVICE")"
grep -q "$uuid" /etc/fstab || echo "UUID=${uuid} ${DATA} xfs defaults,nofail,noatime 0 2" >> /etc/fstab
mount -a

# --- Swap: the first Rust build links many binaries at once -------------------
if [ "$SWAP_GB" -gt 0 ] && [ ! -f "$DATA/swapfile" ]; then
  fallocate -l "${SWAP_GB}G" "$DATA/swapfile"
  chmod 600 "$DATA/swapfile"
  mkswap "$DATA/swapfile"
fi
if [ -f "$DATA/swapfile" ]; then
  grep -q "$DATA/swapfile" /etc/fstab || echo "$DATA/swapfile none swap sw,nofail 0 0" >> /etc/fstab
  swapon -a || true
fi

# --- Docker on the data volume, with compose and buildx ------------------------
mkdir -p /etc/docker "$DATA/docker"
cat > /etc/docker/daemon.json <<EOF
{
  "data-root": "${DATA}/docker",
  "log-driver": "json-file",
  "log-opts": { "max-size": "20m", "max-file": "3" }
}
EOF
arch="$(uname -m)"; [ "$arch" = "aarch64" ] && arch=aarch64 || arch=x86_64
plugins=/usr/local/lib/docker/cli-plugins
mkdir -p "$plugins"
curl -fsSL "https://github.com/docker/compose/releases/latest/download/docker-compose-linux-${arch}" -o "$plugins/docker-compose"
buildx_arch="$( [ "$arch" = aarch64 ] && echo arm64 || echo amd64 )"
buildx_version="$(curl -fsSL https://api.github.com/repos/docker/buildx/releases/latest | jq -r .tag_name)"
curl -fsSL "https://github.com/docker/buildx/releases/download/${buildx_version}/buildx-${buildx_version}.linux-${buildx_arch}" -o "$plugins/docker-buildx"
chmod 755 "$plugins/docker-compose" "$plugins/docker-buildx"
systemctl enable --now docker
usermod -aG docker ec2-user
usermod -aG docker ssm-user 2>/dev/null || true

# --- Nix (Macro's toolchain comes from its flake: `nix develop`) --------------
curl --proto '=https' --tlsv1.2 -sSf -L https://install.determinate.systems/nix \
  | sh -s -- install linux --no-confirm --init systemd

# --- Checkout location, owned by ec2-user --------------------------------------
mkdir -p "$DATA/src"
chown ec2-user:ec2-user "$DATA/src"

echo "bootstrap complete"
