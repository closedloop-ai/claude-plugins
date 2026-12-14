#!/bin/sh
set -eu
mkdir -p parity-report/images
cat > parity-report/verdicts.txt <<'REPORT'
MATCH project-list-sort-open 0 pixels
DIFF settings-members-empty 3 pixels images/9fc3b82027e0fb61a429-crop.png
COMPARE DIFF 1/2 targets identical
REPORT
node -e 'const {writeFileSync} = require("node:fs"); writeFileSync(process.argv[1], Buffer.from(process.argv[2], "base64"))' \
  parity-report/images/9fc3b82027e0fb61a429-crop.png \
  iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAE0lEQVR4nGP4r+AARAxArKCgAAAmsQR+8M10NwAAAABJRU5ErkJggg==
