#!/bin/bash
# Runs inside the 3D machine as the user "agent", and can be run again. It installs a browser that draws with the PC's
# graphics card, for the pages of all agents. PLAYWRIGHT is the version that look.ts uses: other versions refuse to talk to it.
set -euo pipefail
NODE=v26.15.1
: "${PLAYWRIGHT:?is the exact version of playwright-core}"
# After a dropped connection an earlier run can still be busy.
exec 9>~/.viewer.lock
flock 9

updated=
install() {
  local missing=()
  for one in "$@"; do dpkg-query -W -f '${Status}' "$one" 2>/dev/null | grep -q 'ok installed' || missing+=("$one"); done
  [ ${#missing[@]} -eq 0 ] && return
  [ -n "$updated" ] || sudo apt-get -qq update
  updated=1
  sudo DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1 apt-get -qq -y -o DPkg::Lock::Timeout=300 -o Dpkg::Use-Pty=0 install "${missing[@]}" >/dev/null
}
# Node needs libatomic1.
install libatomic1 libegl1 libegl-mesa0 libgl1-mesa-dri libgles2
echo "mesa done"

if [ "$(node --version 2>/dev/null)" != "$NODE" ]; then
  dir=$(mktemp -d); file=node-$NODE-linux-x64.tar.xz
  curl -fsS -o "$dir/$file" "https://nodejs.org/dist/$NODE/$file"
  (cd "$dir" && curl -fsS "https://nodejs.org/dist/$NODE/SHASUMS256.txt" | grep " $file\$" | sha256sum -c --quiet -)
  sudo tar -xJf "$dir/$file" -C /usr/local --strip-components=1 --exclude='*.md' --exclude=LICENSE --no-same-owner
  rm -rf "$dir"
fi
echo "node $(node --version)"

# Some small kernels come without the driver of the virtual card.
if [ ! -e /dev/dri/renderD128 ]; then
  install "linux-modules-extra-$(uname -r)"
  sudo modprobe virtio_gpu
  sudo udevadm settle
fi
[ -e /dev/dri/renderD128 ] || { echo "This VM has no graphics card." >&2; exit 1; }
sudo usermod -aG render,video "$(id -un)"
echo "graphics card done"

folder=~/viewer/pw-$PLAYWRIGHT
core=$folder/node_modules/playwright-core
if [ ! -e "$folder/done" ]; then
  mkdir -p "$folder"
  npm install --silent --no-audit --no-fund --prefix "$folder" "playwright-core@$PLAYWRIGHT"
  # The small browser for work without a screen cannot use a graphics card, so only the full one is needed.
  node "$core/cli.js" install --with-deps --no-shell chromium >/dev/null
  # Without a screen it finds the graphics card only with these arguments. They are set here, because the browser server
  # drops the ones that look.ts sends, and should: with --unsafe any agent could run any program on this machine.
  chrome=$(cd "$folder" && node -p 'require("playwright-core").chromium.executablePath()')
  [ -e "$chrome.real" ] || mv "$chrome" "$chrome.real"
  printf '#!/bin/sh\nexec "%s.real" "$@" --ignore-gpu-blocklist --use-angle=gl-egl\n' "$chrome" > "$chrome"
  chmod 755 "$chrome"
  touch "$folder/done"
fi
echo "browser done"

cat > ~/viewer/start <<S
#!/bin/sh
exec node "$core/cli.js" run-server --host 127.0.0.1 --port 47601
S
chmod 755 ~/viewer/start

# A dropped connection is noticed soon, so the board can connect again.
if [ ! -e /etc/ssh/sshd_config.d/10-agent-comms.conf ]; then
  printf 'ClientAliveInterval 15\nClientAliveCountMax 3\nX11Forwarding no\nAllowAgentForwarding no\n' | sudo tee /etc/ssh/sshd_config.d/10-agent-comms.conf >/dev/null
  sudo systemctl reload ssh
fi
echo "viewer ready"
