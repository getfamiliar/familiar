#!/bin/bash
# Exit 0 as soon as Chromium's DevTools endpoint on 127.0.0.1:<port> answers
# /json/version, 1 otherwise. Reads line by line and returns on the first
# match: Chromium keeps the connection open despite "Connection: close", and
# half-closing the socket (FIN) makes it drop the request unanswered.
set -e

port="${1:-9222}"
exec 3<>"/dev/tcp/127.0.0.1/${port}" || exit 1
printf 'GET /json/version HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n' >&3
while IFS= read -r -t 2 line <&3; do
    case "${line}" in
        *webSocketDebuggerUrl*) exit 0 ;;
    esac
done
exit 1
