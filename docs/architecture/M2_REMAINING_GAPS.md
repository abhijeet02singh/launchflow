# LaunchFlow M2 — Remaining Gaps & Deferred Scope

**Date:** 2026-11-17  
**Governance:** Gate 3 STRICTLY LOCKED

---

## Remaining Limitations & Deferred Items

1. **Gate 3 Live Execution (Intentionally Blocked):**
   - Live `eas build --platform android`, live APK download from Expo CDN, and live GitHub Release creation/asset upload remain blocked by `EXTERNAL_ACTIONS_BLOCKED` until explicit Gate 3 authorization.
   - `ProviderStepExecutor` (`pipelineId === "android"`) and `ExternalActionGatedExecutor` (`github-release`) intentionally fail closed in non-dry-run mode.
2. **Dynamic Expo Configs (`app.config.ts` / `app.config.js`):**
   - Automatic version bumping fails closed (`DYNAMIC_EXPO_CONFIG_UNSUPPORTED_FOR_AUTO_BUMP`) when static `app.json` is absent; dynamic config mutation is deferred.
3. **Android SDK `apksigner` Availability:**
   - `downloadAndVerifyApk` invokes `apksigner verify` when `apksigner` is present on `PATH` or configured via `apksignerPath`, and records `"skipped-unavailable"` when the Android SDK build-tools binary is not installed on the host.
4. **Linux CI Regression:**
   - M2 tests ran on Windows 11 (`win32` x64); Linux CI execution is pending.
5. **M3–M6 Scope (Deferred):**
   - Multi-provider web runtime adapters (Netlify/Railway/Render, M3), parallel DAG + Job Objects (M4), cross-platform CI matrix (M5), and headless API/dashboard (M6) were not touched.

