# Only called in the empty, validated temporary HOME. Instead of installing a
# persistent user service, redirect the CLI's systemctl start to systemd-run.
umask 077
test -x "$candidate"
/usr/bin/systemctl --user list-units --no-legend >/dev/null
if /usr/bin/systemctl --user show --property=LoadState --value "$TEST_UNIT" | grep -q '^loaded$'; then exit 1; fi
mkdir -p bin "$CODEAW_HOME" "$app"
cp "$candidate" "$app/codeaw-bridge"
chmod 700 "$app/codeaw-bridge"
touch "$app/.codeaw-installer"
cat > "$CODEAW_HOME/config.yaml" <<'CONFIG'
listen:
  hosts: ["127.0.0.1"]
  port: 0
agents: {}
autoUpdateAgents: false
mcp:
  enabled: false
CONFIG
cat > bin/systemctl <<'MANAGER'
#!/bin/sh
set -eu
case "$*" in
  "--user list-units --no-legend") exec /usr/bin/systemctl --user list-units --no-legend ;;
  "--user start codeaw-bridge-"*.service) ;;
  *) exit 1 ;;
esac
systemd-run --user --collect --quiet --unit="$TEST_UNIT" --service-type=exec \
  --working-directory="$HOME" -p RuntimeMaxSec=90 -p TimeoutStopSec=10 \
  -p StandardOutput=null -p StandardError=null -p UMask=0077 \
  /usr/bin/env -i PATH=/usr/bin:/bin HOME="$HOME" CODEAW_HOME="$CODEAW_HOME" LANG=C.UTF-8 \
  "$XDG_DATA_HOME/codeaw-bridge/codeaw-bridge" start --headless --config "$CODEAW_HOME/config.yaml"
/usr/bin/systemctl --user show --property=MainPID --value "$TEST_UNIT" > "$HOME/original-pid"
MANAGER
chmod 700 bin/systemctl
