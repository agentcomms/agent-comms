#!/bin/bash
# Runs inside a new VM as the user "agent", and can be run again. It installs what every agent needs. No keys go in here.
set -euo pipefail
NODE=v26.15.1
export DEBIAN_FRONTEND=noninteractive PATH="$HOME/.local/bin:$PATH"
sudo mkdir -p -m 755 /etc/apt/keyrings
curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg >/dev/null
echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | sudo tee /etc/apt/sources.list.d/github-cli.list >/dev/null
# Ubuntu's own git is too old to send a key without being asked for it. See vm-keys.ts.
{ sudo apt-get -qq update && sudo apt-get -qq -y -o Dpkg::Use-Pty=0 install software-properties-common && sudo add-apt-repository -y ppa:git-core/ppa; } >/dev/null || echo "The newer git is not available."
sudo apt-get -qq update
sudo DEBIAN_FRONTEND=noninteractive apt-get -qq -y -o Dpkg::Use-Pty=0 install git gh build-essential python3-venv jq ripgrep unzip zip shellcheck >/dev/null
echo "tools done"

if [ "$(node --version 2>/dev/null)" != "$NODE" ]; then
  dir=$(mktemp -d); file=node-$NODE-linux-x64.tar.xz
  curl -fsS -o "$dir/$file" "https://nodejs.org/dist/$NODE/$file"
  (cd "$dir" && curl -fsS "https://nodejs.org/dist/$NODE/SHASUMS256.txt" | grep " $file\$" | sha256sum -c -)
  sudo tar -xJf "$dir/$file" -C /usr/local --strip-components=1 --exclude='*.md' --exclude=LICENSE --no-same-owner
  rm -rf "$dir"
fi
echo "node $(node --version)"

[ -x ~/.local/bin/uv ] || curl -fsSL https://astral.sh/uv/install.sh | sh >/dev/null 2>&1
~/.local/bin/uv tool install --quiet --upgrade mistral-vibe
echo "$(~/.local/bin/vibe --version)"
# Ubuntu does not let pip install into its own Python, so the agent gets one that is all its own.
[ -x ~/.python/bin/python ] || ~/.local/bin/uv venv --quiet --seed --python 3.12 ~/.python

# The board's command, and the ways Git and gh find the key that the board puts here.
sudo mkdir -p /opt/agent-comms
sudo tee /usr/local/bin/board >/dev/null <<'S'
#!/bin/sh
AGENT_COMMS_HOME="$HOME/.agent-comms" exec node /opt/agent-comms/src/cli.ts "$@"
S
sudo tee /usr/local/bin/look >/dev/null <<'S'
#!/bin/sh
exec node /opt/agent-comms/src/look.ts "$@"
S
sudo tee /usr/local/bin/board-git-credential >/dev/null <<'S'
#!/bin/sh
key="$HOME/.agent-comms/github"
[ "$1" = get ] && [ -s "$key" ] && printf 'username=x-access-token\npassword=%s\n' "$(cat "$key")"
exit 0
S
sudo tee /usr/local/bin/gh >/dev/null <<'S'
#!/bin/sh
key="$HOME/.agent-comms/github"
[ -s "$key" ] && export GH_TOKEN="$(cat "$key")"
exec /usr/bin/gh "$@"
S
sudo chmod 755 /usr/local/bin/board /usr/local/bin/look /usr/local/bin/board-git-credential /usr/local/bin/gh
mkdir -p -m 700 ~/.agent-comms
mkdir -p ~/src
echo '{"port":47600}' > ~/.agent-comms/server.json
git config --global credential.https://github.com.helper /usr/local/bin/board-git-credential
git config --global --get-all include.path | grep -qx '~/.agent-comms/gitconfig' || git config --global --add include.path '~/.agent-comms/gitconfig'
# The key works with https only, so SSH links to GitHub become https links.
git config --global --replace-all url.https://github.com/.insteadOf git@github.com: '^git@'
git config --global --replace-all url.https://github.com/.insteadOf ssh://git@github.com/ '^ssh:'
git config --global init.defaultBranch main

# A dropped connection is noticed soon, so the board can connect again.
printf 'ClientAliveInterval 15\nClientAliveCountMax 3\nX11Forwarding no\nAllowAgentForwarding no\n' | sudo tee /etc/ssh/sshd_config.d/10-agent-comms.conf >/dev/null
sudo systemctl reload ssh

# The agent's own folder is trusted, so Vibe reads the instructions of the repositories in it.
mkdir -p -m 700 ~/.vibe
[ -f ~/.vibe/trusted_folders.toml ] || printf 'trusted = ["%s/src"]\nuntrusted = []\n' "$HOME" > ~/.vibe/trusted_folders.toml
echo "setup done"
