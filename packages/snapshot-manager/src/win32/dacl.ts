import {
  ACCESS_ALLOWED_ACE_TYPE,
  ACL_REVISION,
  AclSizeInformation,
  DACL_SECURITY_INFORMATION,
  ERROR_INSUFFICIENT_BUFFER,
  ERROR_SUCCESS,
  FILE_ALL_ACCESS,
  FILE_FLAG_BACKUP_SEMANTICS,
  FILE_FLAG_OPEN_REPARSE_POINT,
  FILE_GENERIC_EXECUTE,
  FILE_GENERIC_READ,
  FILE_GENERIC_WRITE,
  FILE_SHARE_ALL,
  INHERITED_ACE,
  OPEN_EXISTING,
  OWNER_SECURITY_INFORMATION,
  PROTECTED_DACL_SECURITY_INFORMATION,
  READ_CONTROL,
  SE_DACL_PROTECTED,
  SE_FILE_OBJECT,
  SYSTEM_SID_STRING,
  SecurityImpersonation,
  TOKEN_DUPLICATE,
  TOKEN_IMPERSONATE,
  TOKEN_QUERY,
  TokenUser,
  WRITE_DAC,
  getWin32Bindings,
  isInvalidHandle
} from "./ffi.js";

export interface DaclVerificationResult {
  readonly valid: boolean;
  readonly reason?: string | undefined;
  readonly ownerSid?: string | undefined;
  readonly aceCount?: number | undefined;
  readonly protectedDacl?: boolean | undefined;
}

export class WindowsDaclError extends Error {
  public readonly code: string;
  public readonly win32ErrorCode?: number | undefined;

  constructor(code: string, message: string, win32ErrorCode?: number) {
    super(message);
    this.name = "WindowsDaclError";
    this.code = code;
    this.win32ErrorCode = win32ErrorCode;
  }
}

function sidPointerToString(pSid: unknown): string | undefined {
  const { koffi, kernel32, advapi32 } = getWin32Bindings();
  const strPtrOut: unknown[] = [null];
  if (!advapi32.ConvertSidToStringSidW(pSid, strPtrOut) || !strPtrOut[0]) {
    return undefined;
  }
  try {
    return koffi.decode(strPtrOut[0], "char16", -1) as string;
  } finally {
    kernel32.LocalFree(strPtrOut[0]);
  }
}

/**
 * Resolves the current process user SID as raw bytes (valid Windows SID).
 */
export function getCurrentUserSidBytes(): Buffer {
  const { koffi, kernel32, advapi32 } = getWin32Bindings();
  const tokenHandleOut: unknown[] = [null];
  if (
    !advapi32.OpenProcessToken(kernel32.GetCurrentProcess(), TOKEN_QUERY, tokenHandleOut) ||
    isInvalidHandle(koffi, tokenHandleOut[0])
  ) {
    const err = kernel32.GetLastError();
    throw new WindowsDaclError("SID_RESOLUTION_FAILED", `OpenProcessToken failed with Win32 error ${err}`, err);
  }

  const hToken = tokenHandleOut[0];
  try {
    const returnLen: [number] = [0];
    advapi32.GetTokenInformation(hToken, TokenUser, null, 0, returnLen);
    const err1 = kernel32.GetLastError();
    if (returnLen[0] === 0 || (err1 !== ERROR_INSUFFICIENT_BUFFER && err1 !== ERROR_SUCCESS)) {
      throw new WindowsDaclError(
        "SID_RESOLUTION_FAILED",
        `GetTokenInformation sizing failed with Win32 error ${err1}`,
        err1
      );
    }

    const buf = Buffer.alloc(returnLen[0]);
    if (!advapi32.GetTokenInformation(hToken, TokenUser, buf, buf.length, returnLen)) {
      const err2 = kernel32.GetLastError();
      throw new WindowsDaclError(
        "SID_RESOLUTION_FAILED",
        `GetTokenInformation failed with Win32 error ${err2}`,
        err2
      );
    }

    // TOKEN_USER starts with SID_AND_ATTRIBUTES { PSID Sid; DWORD Attributes; }
    // On 64-bit Windows, PSID is the first 8 bytes (pointer).
    const ptrSize = koffi.sizeof("void*");
    const pSidAddr = ptrSize === 8 ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0));
    if (pSidAddr === 0n) {
      throw new WindowsDaclError("SID_RESOLUTION_FAILED", "TokenUser returned NULL SID pointer.");
    }

    // Validate SID and copy its bytes out of the temporary buffer
    // Note: buf holds the SID bytes after the SID_AND_ATTRIBUTES struct, so pSidAddr points inside buf.
    const bufAddr = koffi.address(buf);
    const offset = Number(pSidAddr - bufAddr);
    if (offset < 0 || offset + 8 > buf.length) {
      throw new WindowsDaclError("SID_RESOLUTION_FAILED", "TokenUser SID pointer out of bounds.");
    }
    const subAuthCount = buf.readUInt8(offset + 1);
    const sidLen = 8 + subAuthCount * 4;
    if (offset + sidLen > buf.length) {
      throw new WindowsDaclError("SID_RESOLUTION_FAILED", "TokenUser SID length exceeds buffer.");
    }
    const sidCopy = Buffer.from(buf.subarray(offset, offset + sidLen));
    if (!advapi32.IsValidSid(sidCopy)) {
      throw new WindowsDaclError("SID_RESOLUTION_FAILED", "Resolved user SID failed IsValidSid.");
    }
    return sidCopy;
  } finally {
    kernel32.CloseHandle(hToken);
  }
}

/**
 * Builds a protected ACL granting FILE_ALL_ACCESS exclusively to the current user and NT AUTHORITY\SYSTEM (S-1-5-18).
 */
function buildProtectedUserAndSystemAcl(userSidBytes: Buffer): Buffer {
  const { kernel32, advapi32 } = getWin32Bindings();
  const sysSidOut: unknown[] = [null];
  if (!advapi32.ConvertStringSidToSidW(SYSTEM_SID_STRING, sysSidOut) || !sysSidOut[0]) {
    const err = kernel32.GetLastError();
    throw new WindowsDaclError(
      "SYSTEM_SID_FAILED",
      `ConvertStringSidToSidW(${SYSTEM_SID_STRING}) failed with Win32 error ${err}`,
      err
    );
  }

  try {
    const pSysSid = sysSidOut[0];
    if (!advapi32.IsValidSid(pSysSid)) {
      throw new WindowsDaclError("SYSTEM_SID_FAILED", "SYSTEM SID failed IsValidSid.");
    }
    const userSidLen = advapi32.GetLengthSid(userSidBytes);
    const sysSidLen = advapi32.GetLengthSid(pSysSid);

    // sizeof(ACL) = 8, each ACCESS_ALLOWED_ACE header+mask = 8 bytes (before SID)
    const aclSize = 8 + (8 + userSidLen) + (8 + sysSidLen);
    // Align to 4-byte DWORD boundary
    const alignedSize = (aclSize + 3) & ~3;
    const aclBuf = Buffer.alloc(alignedSize);

    if (!advapi32.InitializeAcl(aclBuf, alignedSize, ACL_REVISION)) {
      const err = kernel32.GetLastError();
      throw new WindowsDaclError("ACL_BUILD_FAILED", `InitializeAcl failed with Win32 error ${err}`, err);
    }

    if (!advapi32.AddAccessAllowedAce(aclBuf, ACL_REVISION, FILE_ALL_ACCESS, userSidBytes)) {
      const err = kernel32.GetLastError();
      throw new WindowsDaclError(
        "ACL_BUILD_FAILED",
        `AddAccessAllowedAce (user) failed with Win32 error ${err}`,
        err
      );
    }

    if (!advapi32.AddAccessAllowedAce(aclBuf, ACL_REVISION, FILE_ALL_ACCESS, pSysSid)) {
      const err = kernel32.GetLastError();
      throw new WindowsDaclError(
        "ACL_BUILD_FAILED",
        `AddAccessAllowedAce (SYSTEM) failed with Win32 error ${err}`,
        err
      );
    }

    return aclBuf;
  } finally {
    kernel32.LocalFree(sysSidOut[0]);
  }
}

/**
 * Applies a protected User + SYSTEM DACL to an open file or directory handle.
 */
export function applyProtectedDaclToHandle(handle: unknown): void {
  const { advapi32 } = getWin32Bindings();
  const userSidBytes = getCurrentUserSidBytes();
  const aclBuf = buildProtectedUserAndSystemAcl(userSidBytes);
  const securityInformation =
    (DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION) >>> 0;

  const status = advapi32.SetSecurityInfo(
    handle,
    SE_FILE_OBJECT,
    securityInformation,
    null,
    null,
    aclBuf,
    null
  );

  if (status !== ERROR_SUCCESS) {
    throw new WindowsDaclError(
      "SET_SECURITY_INFO_FAILED",
      `SetSecurityInfo failed with Win32 status ${status}`,
      status
    );
  }
}

/**
 * Reads back and verifies the security descriptor on an open file or directory handle.
 * Rejects missing SE_DACL_PROTECTED, inherited ACEs, deny/callback ACEs, or unknown trustee SIDs.
 */
export function verifyProtectedDaclOnHandle(
  handle: unknown,
  expectedUserSidBytes?: Buffer
): DaclVerificationResult {
  const { koffi, kernel32, advapi32 } = getWin32Bindings();
  const userSid = expectedUserSidBytes ?? getCurrentUserSidBytes();

  const pOwnerOut: unknown[] = [null];
  const pDaclOut: unknown[] = [null];
  const pSdOut: unknown[] = [null];

  const status = advapi32.GetSecurityInfo(
    handle,
    SE_FILE_OBJECT,
    OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
    pOwnerOut,
    null,
    pDaclOut,
    null,
    pSdOut
  );

  if (status !== ERROR_SUCCESS) {
    return {
      valid: false,
      reason: `GetSecurityInfo failed with Win32 status ${status}`
    };
  }

  const pSd = pSdOut[0];
  if (!pSd) {
    return { valid: false, reason: "GetSecurityInfo returned NULL security descriptor." };
  }

  const sysSidOut: unknown[] = [null];
  try {
    // 1. Verify SE_DACL_PROTECTED
    const controlOut: [number] = [0];
    const revisionOut: [number] = [0];
    if (!advapi32.GetSecurityDescriptorControl(pSd, controlOut, revisionOut)) {
      return { valid: false, reason: "GetSecurityDescriptorControl failed." };
    }
    const isProtected = (controlOut[0] & SE_DACL_PROTECTED) !== 0;
    if (!isProtected) {
      return {
        valid: false,
        protectedDacl: false,
        reason: "DACL is not protected (SE_DACL_PROTECTED flag is missing)."
      };
    }

    // 2. Verify Owner SID
    const pOwner = pOwnerOut[0];
    if (!pOwner || !advapi32.IsValidSid(pOwner)) {
      return { valid: false, reason: "Security descriptor owner SID is missing or invalid." };
    }
    const ownerSidStr = sidPointerToString(pOwner);
    if (!advapi32.EqualSid(pOwner, userSid)) {
      // Also allow SYSTEM if file was created by SYSTEM, otherwise reject
      if (!advapi32.ConvertStringSidToSidW(SYSTEM_SID_STRING, sysSidOut) || !sysSidOut[0]) {
        return { valid: false, ownerSid: ownerSidStr, reason: "Failed to resolve SYSTEM SID for owner check." };
      }
      if (!advapi32.EqualSid(pOwner, sysSidOut[0])) {
        return {
          valid: false,
          ownerSid: ownerSidStr,
          reason: `Unexpected file owner SID '${ownerSidStr ?? "unknown"}' (expected current user).`
        };
      }
    }

    // 3. Verify DACL is non-NULL (NULL DACL grants Everyone full access!)
    const pDacl = pDaclOut[0];
    if (!pDacl) {
      return {
        valid: false,
        ownerSid: ownerSidStr,
        protectedDacl: isProtected,
        reason: "NULL DACL detected (grants unrestricted access to Everyone)."
      };
    }

    // 4. Bounds-checked ACL inspection
    const aclSizeInfo: Record<string, number> = {
      AceCount: 0,
      AclBytesInUse: 0,
      AclBytesFree: 0
    };
    if (!advapi32.GetAclInformation(pDacl, aclSizeInfo, 12, AclSizeInformation)) {
      return { valid: false, reason: "GetAclInformation failed." };
    }

    const aceCount = aclSizeInfo["AceCount"] ?? 0;
    const aclBytesInUse = aclSizeInfo["AclBytesInUse"] ?? 0;
    if (aclBytesInUse < 8) {
      return { valid: false, reason: `Invalid AclBytesInUse (${aclBytesInUse}).` };
    }

    if (!sysSidOut[0]) {
      if (!advapi32.ConvertStringSidToSidW(SYSTEM_SID_STRING, sysSidOut) || !sysSidOut[0]) {
        return { valid: false, reason: "Failed to resolve SYSTEM SID." };
      }
    }
    const pSysSid = sysSidOut[0];

    let foundUserAce = false;
    let foundSystemAce = false;
    const pDaclAddr = koffi.address(pDacl);

    for (let i = 0; i < aceCount; i++) {
      const pAceOut: unknown[] = [null];
      if (!advapi32.GetAce(pDacl, i, pAceOut) || !pAceOut[0]) {
        return { valid: false, reason: `GetAce failed at index ${i}.` };
      }

      const pAce = pAceOut[0];
      const pAceAddr = koffi.address(pAce);
      const aceOffset = Number(pAceAddr - pDaclAddr);
      if (aceOffset < 8 || aceOffset + 4 > aclBytesInUse) {
        return { valid: false, reason: `ACE ${i} header offset out of ACL bounds.` };
      }

      const header = koffi.decode(pAce, "ACE_HEADER") as {
        AceType: number;
        AceFlags: number;
        AceSize: number;
      };

      if (header.AceSize < 12 || aceOffset + header.AceSize > aclBytesInUse) {
        return { valid: false, reason: `ACE ${i} size (${header.AceSize}) exceeds ACL bounds.` };
      }

      if ((header.AceFlags & INHERITED_ACE) !== 0) {
        return {
          valid: false,
          protectedDacl: isProtected,
          reason: `ACE ${i} carries INHERITED_ACE flag.`
        };
      }

      if (header.AceType !== ACCESS_ALLOWED_ACE_TYPE) {
        return {
          valid: false,
          protectedDacl: isProtected,
          reason: `Disallowed ACE type ${header.AceType} at index ${i} (only ACCESS_ALLOWED_ACE_TYPE is permitted).`
        };
      }

      // ACCESS_ALLOWED_ACE layout: ACE_HEADER (4) + ACCESS_MASK (4) + SID (variable)
      const aceBytes = koffi.decode(pAce, koffi.array("uint8", header.AceSize)) as number[];
      const sidSlice = Buffer.from(aceBytes.slice(8));
      if (!advapi32.IsValidSid(sidSlice)) {
        return { valid: false, reason: `ACE ${i} contains invalid SID.` };
      }
      const sidLen = advapi32.GetLengthSid(sidSlice);
      if (8 + sidLen > header.AceSize) {
        return { valid: false, reason: `ACE ${i} SID length (${sidLen}) exceeds AceSize (${header.AceSize}).` };
      }

      if (advapi32.EqualSid(sidSlice, userSid)) {
        foundUserAce = true;
      } else if (advapi32.EqualSid(sidSlice, pSysSid)) {
        foundSystemAce = true;
      } else {
        const unknownSid = sidPointerToString(sidSlice);
        return {
          valid: false,
          protectedDacl: isProtected,
          reason: `Unexpected trustee SID '${unknownSid ?? "unknown"}' in ACE ${i}.`
        };
      }
    }

    if (!foundUserAce) {
      return {
        valid: false,
        protectedDacl: isProtected,
        aceCount,
        reason: "Protected DACL is missing ACE for current user."
      };
    }

    if (!foundSystemAce) {
      return {
        valid: false,
        protectedDacl: isProtected,
        aceCount,
        reason: "Protected DACL is missing ACE for NT AUTHORITY\\SYSTEM (S-1-5-18)."
      };
    }

    return {
      valid: true,
      ownerSid: ownerSidStr,
      aceCount,
      protectedDacl: isProtected
    };
  } finally {
    if (sysSidOut[0]) {
      kernel32.LocalFree(sysSidOut[0]);
    }
    kernel32.LocalFree(pSd);
  }
}

function openHandleForDacl(targetPath: string, accessMask: number, isDirectory: boolean): unknown {
  const { koffi, kernel32 } = getWin32Bindings();
  const flags =
    FILE_FLAG_OPEN_REPARSE_POINT | (isDirectory ? FILE_FLAG_BACKUP_SEMANTICS : 0);
  const handle = kernel32.CreateFileW(
    targetPath,
    accessMask,
    FILE_SHARE_ALL,
    null,
    OPEN_EXISTING,
    flags,
    null
  );
  if (isInvalidHandle(koffi, handle)) {
    const err = kernel32.GetLastError();
    throw new WindowsDaclError(
      "OPEN_FOR_DACL_FAILED",
      `Failed to open '${targetPath}' for DACL operation (Win32 error ${err}).`,
      err
    );
  }
  return handle;
}

/**
 * Applies a protected User + SYSTEM DACL to `targetPath` and reads back to verify it.
 */
export function applyAndVerifyProtectedDacl(targetPath: string, isDirectory = false): DaclVerificationResult {
  const { kernel32 } = getWin32Bindings();
  const handle = openHandleForDacl(targetPath, READ_CONTROL | WRITE_DAC, isDirectory);
  try {
    applyProtectedDaclToHandle(handle);
    const verification = verifyProtectedDaclOnHandle(handle);
    if (!verification.valid) {
      throw new WindowsDaclError(
        "SECURITY_DESCRIPTOR_VERIFICATION_FAILED",
        `DACL readback verification failed for '${targetPath}': ${verification.reason}`
      );
    }
    return verification;
  } finally {
    kernel32.CloseHandle(handle);
  }
}

/**
 * Reads back and verifies the protected User + SYSTEM DACL on an existing file or directory.
 */
export function verifyProtectedDacl(targetPath: string, isDirectory = false): DaclVerificationResult {
  const { kernel32 } = getWin32Bindings();
  const handle = openHandleForDacl(targetPath, READ_CONTROL, isDirectory);
  try {
    return verifyProtectedDaclOnHandle(handle);
  } finally {
    kernel32.CloseHandle(handle);
  }
}

/**
 * Evaluates effective access on an open handle using DuplicateToken + AccessCheck.
 */
export function checkCurrentProcessAccess(handle: unknown, desiredAccess: number): boolean {
  const { koffi, kernel32, advapi32 } = getWin32Bindings();
  const pSdOut: unknown[] = [null];
  const status = advapi32.GetSecurityInfo(
    handle,
    SE_FILE_OBJECT,
    OWNER_SECURITY_INFORMATION | 0x00000002 /* GROUP */ | DACL_SECURITY_INFORMATION,
    [null],
    [null],
    [null],
    null,
    pSdOut
  );
  if (status !== ERROR_SUCCESS || !pSdOut[0]) {
    return false;
  }
  const pSd = pSdOut[0];
  const procTokenOut: unknown[] = [null];
  const impTokenOut: unknown[] = [null];
  try {
    if (
      !advapi32.OpenProcessToken(
        kernel32.GetCurrentProcess(),
        TOKEN_DUPLICATE | TOKEN_IMPERSONATE | TOKEN_QUERY,
        procTokenOut
      ) ||
      isInvalidHandle(koffi, procTokenOut[0])
    ) {
      return false;
    }
    if (
      !advapi32.DuplicateToken(procTokenOut[0], SecurityImpersonation, impTokenOut) ||
      isInvalidHandle(koffi, impTokenOut[0])
    ) {
      return false;
    }

    const genericMapping = {
      GenericRead: FILE_GENERIC_READ,
      GenericWrite: FILE_GENERIC_WRITE,
      GenericExecute: FILE_GENERIC_EXECUTE,
      GenericAll: FILE_ALL_ACCESS
    };
    const privSet = Buffer.alloc(256);
    const privSetLen: [number] = [privSet.length];
    const grantedAccess: [number] = [0];
    const accessStatus: [boolean] = [false];

    const ok = advapi32.AccessCheck(
      pSd,
      impTokenOut[0],
      desiredAccess,
      genericMapping,
      privSet,
      privSetLen,
      grantedAccess,
      accessStatus
    );
    return ok && accessStatus[0];
  } finally {
    if (impTokenOut[0] && !isInvalidHandle(koffi, impTokenOut[0])) {
      kernel32.CloseHandle(impTokenOut[0]);
    }
    if (procTokenOut[0] && !isInvalidHandle(koffi, procTokenOut[0])) {
      kernel32.CloseHandle(procTokenOut[0]);
    }
    kernel32.LocalFree(pSd);
  }
}

