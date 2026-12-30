# LaunchFlow M2 — Security Verification Report

**Date:** 2026-11-17  
**Governance:** Gate 3 STRICTLY LOCKED

---

## Security Controls Verified

1. **Gate 3 (`EXTERNAL_ACTIONS_BLOCKED`) Preserved:**
   - Verified in `tests/m2-android-release.test.ts`: issuing and passing `--approve` (`ReleaseApprovalToken`) to `launchflow release android` still fails closed with `EXTERNAL_ACTIONS_BLOCKED` at `android-eas-build-apk`.
   - Remote `npx`, `pnpm dlx`, `yarn dlx`, and `corepack` remote package execution remain blocked by M1.3 `assertGate3PackageExecutionPolicy`.
2. **Cryptographic Approval Token (`ReleaseApprovalToken`):**
   - Signed with HMAC-SHA256 using `master.key` (protected by M1.3 User + SYSTEM NTFS DACL with `SE_DACL_PROTECTED = true`).
   - Verified with `crypto.timingSafeEqual`, bound to `planHash`, `intentId`, `versionName`, `versionCode`, `buildProfile`, `targetTag`, `canonicalProjectRoot`, and `workspaceId`.
   - Single-use consumption persisted atomically to `consumed-release-tokens.json` via `atomicReplaceTarget`; replay throws `RELEASE_APPROVAL_ALREADY_CONSUMED`.
3. **SSRF & APK Integrity Controls:**
   - `downloadAndVerifyApk` rejects non-HTTPS URLs, loopback/private/metadata IPs (`127.0.0.1`), oversized payloads (`maxBytes`), truncated downloads (`Content-Length` mismatch), invalid PKZIP headers, missing `AndroidManifest.xml`, and `applicationId`/`versionCode` mismatches.
4. **No Shell Execution & Secret Redaction:**
   - Windows `eas.cmd` resolves to `process.execPath` + verified `eas-cli` JS entry point with `shell: false` and path containment checks.
   - `GitHubClient` redacts secrets via `redactSecrets` on HTTP/network errors.
5. **Crash-Consistent Persistence:**
   - `applyAndroidVersionBump` writes `VERSION_BUMP_IN_PROGRESS` + pre-bump SHA-256 backups before mutating `package.json` and `app.json` via `atomicReplaceTarget`.
   - `syncReleaseDownloadMetadata` enforces both `apkVerified: true` and `releaseVerified: true` before writing via `atomicReplaceTarget`.

