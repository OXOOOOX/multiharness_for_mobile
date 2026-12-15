#!/bin/zsh
# UU forwards the Mac's local SSH port to bbk. The reverse forward carries only Spoke traffic.
set -eu
print '正在通过 SSH 连接 bbk，请保持 UU 远程端口映射开启。按 Ctrl+C 断开隧道。'
exec ssh -NT -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
  -R 127.0.0.1:14310:127.0.0.1:4311 bbk
