# Runs native chat commands in the AppImage. The published 1.12.1 is the control: its commands end with 127.
set -eu -o pipefail
cd "$(dirname "$0")"
mkdir -p /tmp/app; cp "$QA_BUILDS/$QA_BUILD.AppImage" /tmp/app/Halv.AppImage; chmod +x /tmp/app/Halv.AppImage
sha256sum /tmp/app/Halv.AppImage | tee "$QA_OUT/driver.log"; command -v rtk || echo "no other rtk on PATH"
want=fixed; [ "$QA_BUILD" = head ] || want=broken
xvfb-run -a -s "-screen 0 1400x900x24" dbus-run-session -- node drive.mjs /tmp/app/Halv.AppImage "$want" 2>&1 | tee -a "$QA_OUT/driver.log"
