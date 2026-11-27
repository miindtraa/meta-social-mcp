#!/bin/bash
# Paste this whole file into Oracle Cloud when creating the server:
#   Create instance > Show advanced options > Management > "Paste cloud-init script".
# Fill in the two lines marked FILL IN. The server installs itself on first boot (about 10 minutes).
export META_ACCESS_TOKEN='FILL IN: your Meta System User token'
export MCP_PATH_SECRET='FILL IN: the long random secret Claude gave you'
export META_APP_SECRET=''            # optional
export DEFAULT_ACCOUNT='miindtraa'
export TZ_NAME='Asia/Kolkata'
export HOME=/root APP_DIR=/opt/meta-social-mcp
curl -fsSL https://raw.githubusercontent.com/miindtraa/meta-social-mcp/main/deploy/install.sh | bash > /var/log/meta-social-install.log 2>&1
