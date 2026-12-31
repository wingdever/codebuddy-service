[Unit]
Description=Daily CodeBuddy check-in

[Timer]
OnCalendar=*-*-* 08:05:00
Persistent=true
Unit=codebuddy-checkin.service

[Install]
WantedBy=timers.target
