**Keep the live board running with `chaos service`.** `chaos service install` hands the board to the OS:
a per-user LaunchAgent on macOS (KeepAlive, RunAtLoad), a systemd `--user` unit on Linux, running the
board's own serve command on the configured port and logging to `logs/serve.log`. `--dry-run` prints the
file and the commands. `chaos service status` shows running, pid, port, last exit and whether the board
answers; `chaos service logs` tails the log; `chaos service uninstall` undoes it. Install and uninstall are
the owner's, at a terminal. `chaos update` and `chaos up` restart the service instead of a bare process when
one is installed, and the Schedules page lists it as ours. See docs/service.md.
