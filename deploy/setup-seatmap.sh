#!/usr/bin/env bash
set -eu
: "${APP_DIR:?}"
test -x "$APP_DIR/bin/seatmap"
cat >/etc/systemd/system/hkmovie-seatmap.service <<EOF
[Unit]
Description=YuuMovie read-only seat previews
After=network-online.target
[Service]
User=hkmovie
WorkingDirectory=$APP_DIR
ExecStart=$APP_DIR/bin/seatmap
NoNewPrivileges=true
ProtectSystem=strict
PrivateTmp=true
Restart=on-failure
RestartSec=5
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable hkmovie-seatmap
systemctl restart hkmovie-seatmap
systemctl is-active --quiet hkmovie-seatmap
