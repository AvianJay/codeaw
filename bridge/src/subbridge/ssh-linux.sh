#!/bin/sh
# Runs under the authenticated SSH user, never via sudo. Only the action and a
# flag are arguments. Enrollment data is on stdin, not shell source or argv.
set -eu
umask 077
install_linux() {
    sh -s <<'CODEAW_END_INSTALLER'
# INSERT_INSTALLER
CODEAW_END_INSTALLER
}

action=$1
enroll=$2
case "$HOME" in /*) ;; *) exit 20 ;; esac
case "$(uname -s)" in Linux) ;; *) exit 20 ;; esac
case "$(uname -m)" in
    x86_64|amd64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) exit 21 ;;
esac
parent=${XDG_DATA_HOME:-"$HOME/.local/share"}
case "$parent" in /*) ;; *) exit 20 ;; esac
if [ -d "$parent" ]; then parent=$(CDPATH='' cd -- "$parent" && pwd -P); fi
app=${parent%/}/codeaw-bridge
link=$HOME/.local/bin/codeaw-bridge
exe=$app/codeaw-bridge

# Serialize mutations on the target too. Closing the SSH channel cannot leave
# a stale lock file. Keep the lock through the service reconfiguration.
case "$action" in
    logs|probe) ;;
    *) command -v flock >/dev/null || exit 22
       exec 9<"$HOME"
       flock -n 9 || exit 23 ;;
esac
installed=absent
if [ -d "$app" ] && [ ! -L "$app" ] && [ -f "$app/.codeaw-installer" ] &&
   [ ! -L "$app/.codeaw-installer" ] && [ ! -L "$exe" ] &&
   { [ ! -e "$link" ] && [ ! -L "$link" ] || [ "$(readlink "$link")" = "$exe" ]; }; then
    installed=managed
elif [ -e "$app" ] || [ -L "$app" ] || [ -e "$link" ] || [ -L "$link" ] ||
     command -v codeaw-bridge >/dev/null; then
    installed=unmanaged
fi
missing=
for dep in curl tar awk sed mktemp mkdir mv rm ln readlink chmod sha256sum flock systemctl journalctl; do
    command -v "$dep" >/dev/null || missing="$missing $dep"
done
manager=unavailable
if systemctl --user list-units --no-legend >/dev/null 2>&1; then manager=available; fi
linger=unknown
case "$(loginctl show-user "$(id -u)" --property=Linger --value 2>/dev/null || :)" in
    yes) linger=yes ;;
    no) linger=no ;;
esac
if [ "$action" = probe ]; then
    printf 'Linux %s; Bridge: %s; systemd user manager: %s; linger: %s; missing:%s\n' \
        "$arch" "$installed" "$manager" "$linger" "${missing:- none}"
    exit 0
fi
if [ "$action" = remove ] && [ "$installed" = absent ]; then echo "Already removed."; exit 0; fi
[ "$installed" != unmanaged ] || exit 24
[ "$manager" = available ] || exit 25
service() {
    "$exe" service "$1" </dev/null >/dev/null || exit 26
}
reply=
case "$action" in
    install|upgrade)
        if [ "$installed" = absent ] || [ "$action" = upgrade ] || [ ! -x "$exe" ] || [ ! -L "$link" ]; then
            # Run the staged/verified installer in its own shell. It has its
            # own traps and must never consume the enrollment message.
            install_linux </dev/null >/dev/null || exit 27
        fi
        service ensure
        if [ "$enroll" = yes ]; then
            reply=$("$exe" subbridge enroll) || exit 28
        fi
        if [ "$action" = upgrade ]; then service restart; else service start; fi
        printf 'Linux %s: service started.\n' "$arch"
        if [ "$linger" != yes ]; then
            echo "Verify systemd user lingering; the service may stop at logout."
        fi
        if [ "$enroll" = yes ]; then printf 'ENROLLED:%s\n' "$reply"; fi
        ;;
    remove)
        # This command checks the requested Bridge ID before any deletion.
        [ "$enroll" = yes ] && "$exe" subbridge forget >/dev/null || exit 28
        service uninstall
        rm -f -- "$link"
        rm -rf -- "$app"
        echo "Removed. Configuration and data retained."
        ;;
    logs) "$exe" service logs || exit 29 ;;
    start|stop|restart)
        [ "$installed" = managed ] || exit 30
        service "$action"
        printf 'Service %s succeeded.\n' "$action"
        ;;
    *) exit 31 ;;
esac
