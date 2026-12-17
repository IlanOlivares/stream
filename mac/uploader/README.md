# Subsplash Uploader (Mac Mini)

Backup of the scripts that live in Desktop › Subsplash › `_uploader` on the Administrator's Mac Mini.
Install or update there with `bash ~/Desktop/Subsplash/_uploader/install.sh`; the runbook's Recordings section explains what they do.

- `watch.sh`: every minute; uploads new exports in `<SERIES>/OUTPUT` to Subsplash through Transmit, and starts `fetch.sh`.
- `fetch.sh` + `pick.js`: copies the service's HyperDeck recording into `<SERIES>/SOURCE` (Wednesday 10:00 pm, Sunday 3:00 pm, special days in `pulls.txt`).
- `report.sh`: tells the worker's `/files` route about transfers (dashboard and phone messages), with the `FILES_TOKEN` secret.
- `folders.txt`: service series → folder names. `pulls.txt`: special days.
