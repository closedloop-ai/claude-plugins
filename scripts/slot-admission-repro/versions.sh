#!/bin/bash
# One line per tool that the slot start and its admission check use.
echo "os: $(. /etc/os-release; echo "$PRETTY_NAME")"
echo "kernel: $(uname -r)"
echo "ps: $(ps --version 2>&1 | head -1) at $(readlink -f "$(command -v ps)")"
echo "bash: $(bash --version | head -1)"
echo "coreutils: $(mkdir --version 2>&1 | head -1) at $(readlink -f "$(command -v mkdir)")"
echo "sh: $(readlink -f /bin/sh)"
echo "node: $(node --version)"
echo "git: $(git --version)"
echo "packages: $(dpkg-query -W -f='${Package} ${Version}; ' procps bash coreutils rust-coreutils libc6 2>/dev/null)"
echo "cores: $(nproc), user: $(id -u), tmp: $(stat -f -c %T /tmp)"
