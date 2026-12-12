#!/usr/bin/env bash
# Adapted from Rakazo (infra/sandboxes/computer/Dockerfile), Apache-2.0. Modified by OwnBot contributors.
set -euo pipefail

case "$1" in
  chromium)
    rm /usr/share/keyrings/ownbot-browser.gpg
    apt-get install -y --no-install-recommends chromium
    chromium --version ;;
  chrome)
    source_list=/etc/apt/sources.list.d/google-chrome.list
    printf '%s\n' 'deb [signed-by=/usr/share/keyrings/ownbot-browser.gpg arch=amd64] https://dl.google.com/linux/chrome/deb/ stable main' > "$source_list"
    printf '%s\n' 'repo_add_once="false"' > /etc/default/google-chrome
    apt-get -o APT::Update::Error-Mode=any update
    apt-get install -y --no-install-recommends google-chrome-stable
    rm -f "$source_list"
    google-chrome-stable --version ;;
  brave)
    source_list=/etc/apt/sources.list.d/brave-browser-release.list
    printf 'deb [signed-by=/usr/share/keyrings/ownbot-browser.gpg arch=%s] https://brave-browser-apt-release.s3.brave.com/ stable main\n' "$(dpkg --print-architecture)" > "$source_list"
    apt-get -o APT::Update::Error-Mode=any update
    apt-get install -y --no-install-recommends brave-browser
    rm -f "$source_list"
    mkdir -p /etc/brave/policies/managed
    printf '%s\n' '{' \
      '  "BraveRewardsDisabled": true,' \
      '  "BraveWalletDisabled": true,' \
      '  "BraveAIChatEnabled": false,' \
      '  "BraveVPNDisabled": true,' \
      '  "BraveNewsDisabled": true,' \
      '  "BraveTalkDisabled": true,' \
      '  "BraveP3AEnabled": false,' \
      '  "BraveStatsPingEnabled": false' \
      '}' > /etc/brave/policies/managed/ownbot-brave.json
    brave-browser --version ;;
  *) echo 'BROWSER must be chromium, chrome or brave' >&2; exit 1 ;;
esac
