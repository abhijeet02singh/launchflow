# LaunchFlow M2 — Final Acceptance Decision

**Audit Date:** 2026-11-17  
**Workspace:** `c:\Users\ankit\Downloads\project\launchflow`  
**Gate 3 Status:** **STRICTLY LOCKED**

---

## Final Decision: **`C. M2 ACCEPTANCE BLOCKED`**

### Rationale
While the core M2 implementation is well-structured and all **45/45 test files (1070/1070 tests)** pass on Windows 11 NTFS, two **P1 security/integrity requirements** from the M2 acceptance criteria failed direct source verification:
1. **P1-1 ([`github-client.ts:552-566`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/github-adapter/src/github-client.ts#L552-L566)):** `uploadReleaseAsset` reuses existing `"uploaded"` remote assets based on `name` and `size` alone without verifying `expectedSha256`.
2. **P1-2 ([`apk-verifier.ts:154-158`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/release-engine/src/apk-verifier.ts#L154-L158)):** `downloadAndVerifyApk` does not use `redirect: "manual"` or revalidate HTTP redirect `Location` targets against SSRF rules.

### Required Remediation Before Re-Audit & M3 Planning
1. Fix **P1-1** (verify `expectedSha256` on existing GitHub release assets, e.g. via companion `.sha256` asset or digest verification, and add negative test).
2. Fix **P1-2** (implement bounded manual redirect handling with HTTPS + `validateHostname` + `resolveAndVerifyHostname` revalidation on every hop, and add SSRF redirect test).
3. Recommended **P2** cleanup: wire `LocalFileMutationStepExecutor` and `launchflow release android --reconcile` end-to-end, and add an internal active-transaction guard in `applyAndroidVersionBump`.
4. **M3 Planning Readiness:** **Wait for P1-1 and P1-2 remediation** (M3 planning should begin only after M2 achieves `M2 ACCEPTED` / `M2 CONDITIONALLY ACCEPTED`).

