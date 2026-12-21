# Runs only in the temporary, empty test HOME.
mkdir -p bin payload/web
echo fixture > payload/web/index.html
cat > payload/codeaw-bridge <<'CLI'
#!/bin/sh
set -eu
case "$1" in
    --help) exit 0 ;;
    service)
        if [ "$2" = ensure ]; then mkdir -p "$CODEAW_HOME"; touch "$CODEAW_HOME/config.yaml"; fi
        echo "$2" >> "$HOME/service-actions" ;;
    subbridge)
        read -r input
        case "$input" in
            *'"expected":"b_00000000000000000000000000000000"'*) ;;
            *'"expected":'*) exit 1 ;;
        esac
        echo '{"bridgeId":"b_00000000000000000000000000000000"}' ;;
    *) exit 1 ;;
esac
CLI
if [ -n "$candidate" ]; then cp "$candidate" payload/codeaw-bridge; fi
cat > bin/curl <<'CURL'
#!/bin/sh
set -eu
[ ! -f "$HOME/fail-download" ]
while [ "$1" != --output ]; do shift; done
echo "$3" >> "$HOME/downloads"
cp "$HOME/${3##*/}" "$2"
CURL
printf '#!/bin/sh\nexit 0\n' > bin/systemctl
printf '#!/bin/sh\necho yes\n' > bin/loginctl
chmod +x bin/* payload/codeaw-bridge
GZIP=-1 tar -czf archive -C payload .
for arch in x64 arm64 x64-musl arm64-musl; do ln archive "codeaw-bridge-linux-$arch.tar.gz"; done
sha256sum codeaw-bridge-linux-*.tar.gz > SHA256SUMS
