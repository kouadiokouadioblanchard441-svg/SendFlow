---
name: Replit Node patch versions
description: Runtime catalog limits and custom Node patch-version setup in this SendFlow workspace.
---

Check the live managed module catalog before choosing a custom Node binary. Its available patch version changes, so an earlier mismatch with the Plesk runtime may no longer apply.

**Why:** Production packaging requires a builder matching the Plesk runtime, but the managed catalog can catch up with that runtime. A previous patch-version limitation must not become a permanent custom-toolchain requirement.

**How to apply:** Prefer the managed module when its version matches. Only use a checksummed official binary temporarily for production builds when it does not; do not alter the Replit Run configuration merely to pin a build toolchain.
