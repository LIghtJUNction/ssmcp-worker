# Changelog

## 0.2.2 · 2026-12-24

- Verify and pin single-owner OAuth consumer account identity.
- Document plugin registry integration and dynamic publisher hostnames.
- Verify native SSMCP v0.30.11 publisher and consumer interoperability through an isolated Worker WSS/HTTPS fixture, including read-only and anonymous access denial. The shared WASM receiver sources remain pinned to the compatible v0.27.0 revision; native batch and newer Meter-only capabilities are not enabled by this release.

## 0.2.1 · 2026-12-21

- Add per-agent inboxes and delivery on subsequent tool calls, relay-write reconciliation, and mobile approval for publisher login.
- Pin shared receiver code to SSMCP v0.27.0 and document the three WASM source files.
- Update SimpleWebAuthn Server to 14.2.1 and Wrangler to 4.176.0; require Node.js 22.19 or later.
- Add a credential-free CI test workflow that builds the receiver WASM and runs Node tests.
