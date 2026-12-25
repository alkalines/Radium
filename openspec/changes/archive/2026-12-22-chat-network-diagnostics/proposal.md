## Why

The web Session shows a bare browser “network error” when a chat connection fails. This leaves readers unable to tell whether a reply had started streaming or when to check the logs.

## What changes

`apps/web` adds transient diagnostics to the existing failure card and Copy error action. Gateway routing, ACP, retries and saved history are out of scope.
