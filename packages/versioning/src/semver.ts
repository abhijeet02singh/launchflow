import { LaunchFlowError, type ReleaseBumpType } from "@launchflow/core";

export const GOOGLE_PLAY_MAX_VERSION_CODE = 2_100_000_000;

export interface SemVer {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease?: readonly string[] | undefined;
}

const SEMVER_REGEX =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

export function isValidSemVer(raw: string): boolean {
  return SEMVER_REGEX.test(raw.trim());
}

export function parseSemVer(raw: string): SemVer {
  const trimmed = raw.trim();
  const match = SEMVER_REGEX.exec(trimmed);
  if (!match) {
    throw new LaunchFlowError(
      `Invalid SemVer string "${raw}". Expected MAJOR.MINOR.PATCH.`,
      "INVALID_SEMVER",
      "Provide a valid semantic version such as 1.0.0."
    );
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = match[4] ? match[4].split(".") : undefined;
  return prerelease ? { major, minor, patch, prerelease } : { major, minor, patch };
}

export function formatSemVer(sv: SemVer): string {
  const base = `${sv.major}.${sv.minor}.${sv.patch}`;
  return sv.prerelease && sv.prerelease.length > 0 ? `${base}-${sv.prerelease.join(".")}` : base;
}

export function compareSemVer(aRaw: string | SemVer, bRaw: string | SemVer): -1 | 0 | 1 {
  const a = typeof aRaw === "string" ? parseSemVer(aRaw) : aRaw;
  const b = typeof bRaw === "string" ? parseSemVer(bRaw) : bRaw;

  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  const aPre = a.prerelease ?? [];
  const bPre = b.prerelease ?? [];
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number(ai) - Number(bi);
      if (diff !== 0) return diff < 0 ? -1 : 1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

export function bumpSemVer(currentRaw: string, bumpType: ReleaseBumpType): string {
  const parsed = parseSemVer(currentRaw);
  if (bumpType === "major") {
    return `${parsed.major + 1}.0.0`;
  }
  if (bumpType === "minor") {
    return `${parsed.major}.${parsed.minor + 1}.0`;
  }
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
}

export function validateAndroidVersionCode(code: unknown): number {
  if (
    typeof code !== "number" ||
    !Number.isInteger(code) ||
    code < 1 ||
    code > GOOGLE_PLAY_MAX_VERSION_CODE
  ) {
    throw new LaunchFlowError(
      `Invalid Android versionCode "${String(code)}". Must be an integer between 1 and ${GOOGLE_PLAY_MAX_VERSION_CODE}.`,
      "INVALID_VERSION_CODE",
      "Set expo.android.versionCode in app.json to a positive integer."
    );
  }
  return code;
}

export function bumpAndroidVersionCode(currentCode: unknown): number {
  const valid = validateAndroidVersionCode(currentCode);
  if (valid >= GOOGLE_PLAY_MAX_VERSION_CODE) {
    throw new LaunchFlowError(
      `Android versionCode ${valid} has reached Google Play maximum (${GOOGLE_PLAY_MAX_VERSION_CODE}).`,
      "VERSION_CODE_OVERFLOW"
    );
  }
  return valid + 1;
}

