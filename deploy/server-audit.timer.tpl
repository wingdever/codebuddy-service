[Unit]
Description=Daily read-only server audit

[Timer]
OnCalendar=*-*-* 04:00:00
Persistent=true
Unit=server-audit.service

[Install]
WantedBy=timers.target
