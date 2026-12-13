# Source this before touching the shared cluster, PID file or run artifacts.
# The npm launcher kills the PID in ~/.yaci-cli/yaci-cli.pid on every 'up'.
# Keep the advisory lock in the parent shell until teardown has finished.
yaci_lock() {
  mkdir -p "$HOME/.yaci-cli"
  exec 9>>"$HOME/.yaci-cli/agent-leash.lock"
  if command -v flock >/dev/null 2>&1; then
    if ! flock -n 9; then
      echo "Another Agent-Leash run is using Yaci. Waiting for it to finish ..."
      flock 9
    fi
  else
    # macOS ships Perl but does not normally ship the flock command.
    perl -e 'open(my $fd, ">>&=", 9) or die $!;
      flock($fd, 6) or do {
        warn "Another Agent-Leash run is using Yaci. Waiting for it to finish ...\n";
        flock($fd, 2) or die $!;
      }'
  fi

  # A persistent cluster started outside these recipes does not hold our lock.
  YACI_PIDFILE="$HOME/.yaci-cli/yaci-cli.pid"
  if [ -f "$YACI_PIDFILE" ]; then
    existing_pid=$(cat "$YACI_PIDFILE")
    case "$existing_pid" in
      ''|0*|*[!0-9]*) echo "Invalid Yaci PID file: $YACI_PIDFILE" >&2; exit 1 ;;
    esac
    if kill -0 "$existing_pid" 2>/dev/null; then
      echo "Yaci PID file points to active PID $existing_pid. Stop the existing devnet before starting another." >&2
      exit 1
    fi
    rm -f "$YACI_PIDFILE"
  fi
}
