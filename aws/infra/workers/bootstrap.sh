#!/bin/bash
# EC2 user data for the host that runs Macro's workers (sync, AI editing).
# Rendered by index.ts, which fills in the __PLACEHOLDERS__. Runs at first boot.
#
# Layout:
#   /srv/macro-workers/<service>   per-service state on the EBS data volume
#   docker network "macro"         containers reach each other as macro-<service>
#   SSM parameter __PARAM_NAME__   JSON: what to run (see index.ts, `hostConfig`)
#   Secrets Manager                one JSON secret per service: {"BINDING": "value"}
#
# Rolling out: `pulumi up` updates the SSM parameter; a timer notices within a
# minute and restarts the services, adding or removing any that changed.
set -euo pipefail

REGION="__REGION__"
VOLUME_ID="__VOLUME_ID__"
PARAM_NAME="__PARAM_NAME__"
LOG_GROUP="__LOG_GROUP__"
DATA_DIR=/srv/macro-workers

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
  mkfs.xfs -L macro-workers "$DEVICE"
fi
mkdir -p "$DATA_DIR"
uuid="$(blkid -s UUID -o value "$DEVICE")"
grep -q "$uuid" /etc/fstab || echo "UUID=${uuid} ${DATA_DIR} xfs defaults,nofail,noatime 0 2" >> /etc/fstab
mount -a

docker network inspect macro >/dev/null 2>&1 || docker network create macro

# --- Per-service start script --------------------------------------------------
cat > /usr/local/bin/macro-worker-start <<EOF
#!/bin/bash
# macro-worker-start <service>: run one service from the SSM config.
set -euo pipefail
name="\$1"
config="\$(aws ssm get-parameter --region ${REGION} --name ${PARAM_NAME} --query Parameter.Value --output text)"
svc="\$(jq -c --arg n "\$name" '.services[\$n] // empty' <<<"\$config")"
[ -n "\$svc" ] || { echo "service \$name is not in the config" >&2; exit 1; }
image="\$(jq -r .image <<<"\$svc")"
port="\$(jq -r '.port // empty' <<<"\$svc")"
secret="\$(jq -r '.secretArn // empty' <<<"\$svc")"

env_file="/run/macro-workers/\$name.env"
install -d -m 700 /run/macro-workers
umask 077
{
  jq -r '.env // {} | to_entries[] | "\(.key)=\(.value)"' <<<"\$svc"
  jq -r '.vars // {} | to_entries[] | "WORKER_VAR_\(.key)=\(.value)"' <<<"\$svc"
  if [ -n "\$secret" ]; then
    aws secretsmanager get-secret-value --region ${REGION} --secret-id "\$secret" --query SecretString --output text \
      | jq -r 'to_entries[] | "WORKER_SECRET_\(.key)=\(.value)"'
  fi
} > "\$env_file"

mkdir -p "${DATA_DIR}/\$name"
# The images run as \`node\` (uid 1000).
chown 1000:1000 "${DATA_DIR}/\$name"

registry="\${image%%/*}"
if [[ "\$registry" == *.dkr.ecr.*.amazonaws.com ]]; then
  aws ecr get-login-password --region ${REGION} | docker login --username AWS --password-stdin "\$registry" >/dev/null
fi
docker pull "\$image"
docker rm -f "macro-\$name" >/dev/null 2>&1 || true
publish=()
[ -n "\$port" ] && publish=(-p "\$port:\$port")
exec docker run --name "macro-\$name" --rm \
  --network macro \
  --env-file "\$env_file" \
  -v "${DATA_DIR}/\$name:/data" \
  "\${publish[@]}" \
  --stop-timeout 30 \
  --log-driver awslogs \
  --log-opt awslogs-region=${REGION} \
  --log-opt awslogs-group=${LOG_GROUP} \
  --log-opt "awslogs-stream=\$name" \
  "\$image"
EOF
chmod 755 /usr/local/bin/macro-worker-start

cat > /etc/systemd/system/macro-worker@.service <<EOF
[Unit]
Description=Macro worker %i
After=docker.service network-online.target
Wants=network-online.target
Requires=docker.service
RequiresMountsFor=${DATA_DIR}

[Service]
ExecStart=/usr/local/bin/macro-worker-start %i
ExecStop=/usr/bin/docker stop -t 30 macro-%i
Restart=always
RestartSec=5
TimeoutStopSec=45

[Install]
WantedBy=multi-user.target
EOF

# --- Apply the config: start what it lists, stop what it no longer lists ------
cat > /usr/local/bin/macro-workers-apply <<EOF
#!/bin/bash
# macro-workers-apply [--if-changed]: converge running services on the config.
set -euo pipefail
version="\$(aws ssm get-parameter --region ${REGION} --name ${PARAM_NAME} --query Parameter.Version --output text)"
state=/var/lib/macro-workers/config-version
mkdir -p /var/lib/macro-workers
if [ "\${1:-}" = "--if-changed" ] && [ "\$(cat "\$state" 2>/dev/null || true)" = "\$version" ]; then
  exit 0
fi
config="\$(aws ssm get-parameter --region ${REGION} --name ${PARAM_NAME} --query Parameter.Value --output text)"
wanted="\$(jq -r '.services | keys[]' <<<"\$config")"
for unit in \$(systemctl list-units --all --plain --no-legend 'macro-worker@*.service' | awk '{print \$1}'); do
  name="\${unit#macro-worker@}"; name="\${name%.service}"
  grep -qx "\$name" <<<"\$wanted" || systemctl disable --now "\$unit"
done
for name in \$wanted; do
  systemctl enable "macro-worker@\$name.service"
  systemctl restart "macro-worker@\$name.service"
done
echo "\$version" > "\$state"
EOF
chmod 755 /usr/local/bin/macro-workers-apply

cat > /etc/systemd/system/macro-workers-apply.service <<EOF
[Unit]
Description=Apply Macro workers config when it changes
After=docker.service
[Service]
Type=oneshot
ExecStart=/usr/local/bin/macro-workers-apply --if-changed
EOF

cat > /etc/systemd/system/macro-workers-apply.timer <<EOF
[Unit]
Description=Check Macro workers config every minute
[Timer]
OnBootSec=2min
OnUnitActiveSec=1min
[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
/usr/local/bin/macro-workers-apply
systemctl enable --now macro-workers-apply.timer
