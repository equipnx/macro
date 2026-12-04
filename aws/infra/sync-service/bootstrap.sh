#!/bin/bash
# EC2 user data for the self-hosted sync service. Rendered by index.ts, which
# fills in the __PLACEHOLDERS__. Runs once at first boot.
#
# Layout:
#   /srv/macro-sync               the EBS data volume (Durable Objects, D1, KV, R2)
#   /usr/local/bin/macro-sync-*   start and config-watch scripts
#   SSM parameter __PARAM_NAME__  JSON {"image": "...", "vars": {...}}: what to run
#   Secrets Manager __SECRET_ARN__ JSON {"BINDING": "value"}: worker secrets
#
# Rolling out a new image or var: `pulumi up` updates the SSM parameter, and
# the watch timer restarts the service within a minute.
set -euo pipefail

REGION="__REGION__"
VOLUME_ID="__VOLUME_ID__"
PARAM_NAME="__PARAM_NAME__"
SECRET_ARN="__SECRET_ARN__"
LOG_GROUP="__LOG_GROUP__"
DATA_DIR=/srv/macro-sync

dnf install -y docker jq
systemctl enable --now docker

# --- Data volume -------------------------------------------------------------
# Nitro instances expose EBS volumes as NVMe devices; find ours by volume id.
dev_id="nvme-Amazon_Elastic_Block_Store_${VOLUME_ID//-/}"
for _ in $(seq 1 60); do
  [ -e "/dev/disk/by-id/${dev_id}" ] && break
  sleep 5
done
DEVICE="$(readlink -f "/dev/disk/by-id/${dev_id}")"
[ -b "$DEVICE" ] || { echo "data volume ${VOLUME_ID} never attached" >&2; exit 1; }

# Format only a blank volume: never reformat existing document state.
if ! blkid "$DEVICE" >/dev/null 2>&1; then
  mkfs.xfs -L macro-sync "$DEVICE"
fi
mkdir -p "$DATA_DIR"
uuid="$(blkid -s UUID -o value "$DEVICE")"
grep -q "$uuid" /etc/fstab || echo "UUID=${uuid} ${DATA_DIR} xfs defaults,nofail,noatime 0 2" >> /etc/fstab
mount -a
# The image runs as `node` (uid 1000).
chown 1000:1000 "$DATA_DIR"

# --- Start script ------------------------------------------------------------
cat > /usr/local/bin/macro-sync-start <<EOF
#!/bin/bash
set -euo pipefail
config="\$(aws ssm get-parameter --region ${REGION} --name ${PARAM_NAME} --query Parameter.Value --output text)"
image="\$(jq -r .image <<<"\$config")"
env_file=/run/macro-sync/env
install -d -m 700 /run/macro-sync
umask 077
{
  jq -r '.vars // {} | to_entries[] | "WORKER_VAR_\(.key)=\(.value)"' <<<"\$config"
  aws secretsmanager get-secret-value --region ${REGION} --secret-id ${SECRET_ARN} --query SecretString --output text \
    | jq -r 'to_entries[] | "WORKER_SECRET_\(.key)=\(.value)"'
} > "\$env_file"
registry="\${image%%/*}"
if [[ "\$registry" == *.dkr.ecr.*.amazonaws.com ]]; then
  aws ecr get-login-password --region ${REGION} | docker login --username AWS --password-stdin "\$registry" >/dev/null
fi
docker pull "\$image"
docker rm -f macro-sync >/dev/null 2>&1 || true
exec docker run --name macro-sync --rm \
  --env-file "\$env_file" \
  -v ${DATA_DIR}:/data \
  -p 8787:8787 \
  --stop-timeout 30 \
  --log-driver awslogs \
  --log-opt awslogs-region=${REGION} \
  --log-opt awslogs-group=${LOG_GROUP} \
  --log-opt awslogs-stream=sync \
  "\$image"
EOF
chmod 755 /usr/local/bin/macro-sync-start

cat > /etc/systemd/system/macro-sync.service <<EOF
[Unit]
Description=Macro sync service
After=docker.service network-online.target
Wants=network-online.target
Requires=docker.service
RequiresMountsFor=${DATA_DIR}

[Service]
ExecStart=/usr/local/bin/macro-sync-start
ExecStop=/usr/bin/docker stop -t 30 macro-sync
Restart=always
RestartSec=5
TimeoutStopSec=45

[Install]
WantedBy=multi-user.target
EOF

# --- Config watch: restart when the SSM parameter changes -------------------
cat > /usr/local/bin/macro-sync-config-watch <<EOF
#!/bin/bash
set -euo pipefail
version="\$(aws ssm get-parameter --region ${REGION} --name ${PARAM_NAME} --query Parameter.Version --output text)"
state=/var/lib/macro-sync/config-version
mkdir -p /var/lib/macro-sync
if [ "\$(cat "\$state" 2>/dev/null || true)" != "\$version" ]; then
  echo "\$version" > "\$state"
  systemctl restart macro-sync.service
fi
EOF
chmod 755 /usr/local/bin/macro-sync-config-watch

cat > /etc/systemd/system/macro-sync-config-watch.service <<EOF
[Unit]
Description=Restart Macro sync when its SSM config changes
[Service]
Type=oneshot
ExecStart=/usr/local/bin/macro-sync-config-watch
EOF

cat > /etc/systemd/system/macro-sync-config-watch.timer <<EOF
[Unit]
Description=Check Macro sync config every minute
[Timer]
OnBootSec=2min
OnUnitActiveSec=1min
[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
# Record the current version so the first watch tick does not restart.
mkdir -p /var/lib/macro-sync
aws ssm get-parameter --region "$REGION" --name "$PARAM_NAME" --query Parameter.Version --output text > /var/lib/macro-sync/config-version
systemctl enable --now macro-sync.service macro-sync-config-watch.timer
