export function zeroizeBuffer(buffer: Buffer): void {
  buffer.fill(0);
}

export class EphemeralCredentialBroker {
  private readonly _store = new Map<string, string>();

  public setCredential(key: string, value: string): void {
    if (!key || !value) return;
    this._store.set(key, value);
  }

  public getCredential(key: string): string | null {
    return this._store.get(key) ?? null;
  }

  public deleteCredential(key: string): void {
    this._store.delete(key);
  }

  public clear(): void {
    this._store.clear();
  }

  /**
   * Executes an async callback with ephemeral access to a credential,
   * immediately scrubbing and dereferencing the secret upon completion or failure.
   */
  public async withEphemeralCredential<T>(
    key: string,
    value: string,
    action: (secret: string) => Promise<T>
  ): Promise<T> {
    this._store.set(key, value);
    try {
      return await action(value);
    } finally {
      this._store.delete(key);
    }
  }
}

/**
 * Builds a minimal, sanitized environment dictionary for spawning external child processes.
 * Strips all ambient secret variables while guaranteeing critical OS execution keys
 * on Windows and POSIX.
 */
export function buildMinimalCliEnv(
  platform: NodeJS.Platform = process.platform,
  providerEnvOverrides: Readonly<Record<string, string>> = {},
  sourceEnv: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const minimal: Record<string, string> = {};

  // Standard safe variables
  const safePosixKeys = ["PATH", "HOME", "USER", "SHELL", "LANG", "LC_ALL", "TMPDIR", "CI", "NO_COLOR"];
  for (const k of safePosixKeys) {
    if (sourceEnv[k] !== undefined) {
      minimal[k] = sourceEnv[k]!;
    }
  }

  // Windows critical system runtime variables
  if (platform === "win32") {
    const winKeys = [
      "SYSTEMROOT",
      "SYSTEMDRIVE",
      "WINDIR",
      "COMSPEC",
      "PATHEXT",
      "TEMP",
      "TMP",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA"
    ];
    for (const k of winKeys) {
      // Case-insensitive lookup for Windows env keys
      const srcKey = Object.keys(sourceEnv).find((key) => key.toUpperCase() === k);
      if (srcKey && sourceEnv[srcKey] !== undefined) {
        minimal[k] = sourceEnv[srcKey]!;
      }
    }
  }

  // Strip any accidental ambient secrets that might have been named in PATH-adjacent keys
  for (const k of Object.keys(minimal)) {
    if (/TOKEN|SECRET|PASSWORD|AUTH|KEY/i.test(k) && k !== "PATHEXT") {
      delete minimal[k];
    }
  }

  // Apply explicit, caller-approved provider environment variables
  for (const [k, v] of Object.entries(providerEnvOverrides)) {
    if (typeof v === "string") {
      minimal[k] = v;
    }
  }

  return minimal;
}

