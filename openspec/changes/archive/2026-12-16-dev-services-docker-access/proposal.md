## Why

Local Docker socket permissions can prevent service startup, and the root dev script currently continues into migrations after failure.

## What changes

Root workspace scripts select Docker privileges for local development and stop on startup errors. Deployment commands and package boundaries are out of scope.
