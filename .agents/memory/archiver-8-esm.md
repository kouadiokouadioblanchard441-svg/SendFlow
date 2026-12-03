---
name: Archiver 8 ESM API
description: Compatibility requirements for ZIP generation after upgrading the Archiver dependency.
---

Use Archiver 8 through its ESM exports, constructing ZIPs with `ZipArchive`. Do not call `require("archiver")` as a factory: its Node `require()` bridge exposes named exports, not a callable function.

**Why:** Archiver 8 is ESM-only and replaced the old `archiver("zip", options)` factory with the `ZipArchive` class. The previous CommonJS-style call failed at runtime when the identity ZIP endpoint was used.

**How to apply:** When changing Archiver versions or its import, build the API and generate a ZIP smoke fixture that is integrity-checked and read back. Keep the package external in the bundled API so the production runtime resolves the installed ESM package.
