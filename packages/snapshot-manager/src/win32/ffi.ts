import { createRequire } from "node:module";

/**
 * Lazy Win32 FFI loader using Koffi.
 * Only loads native DLLs when running on `process.platform === "win32"`.
 */

// Win32 Constants
export const INVALID_HANDLE_VALUE_ADDR = 0xffffffffffffffffn;
export const GENERIC_READ = 0x80000000;
export const GENERIC_WRITE = 0x40000000;
export const READ_CONTROL = 0x00020000;
export const WRITE_DAC = 0x00040000;
export const SYNCHRONIZE = 0x00100000;

export const FILE_SHARE_READ = 0x00000001;
export const FILE_SHARE_WRITE = 0x00000002;
export const FILE_SHARE_DELETE = 0x00000004;
export const FILE_SHARE_ALL = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;

export const OPEN_EXISTING = 3;
export const FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400;
export const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
export const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;

export const VOLUME_NAME_GUID = 0x1;

// Security / ACL constants
export const SE_FILE_OBJECT = 1;
export const OWNER_SECURITY_INFORMATION = 0x00000001;
export const DACL_SECURITY_INFORMATION = 0x00000004;
export const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000;
export const SE_DACL_PROTECTED = 0x1000;

export const ACL_REVISION = 2;
export const ACCESS_ALLOWED_ACE_TYPE = 0;
export const ACCESS_DENIED_ACE_TYPE = 1;
export const INHERITED_ACE = 0x10;
export const AclSizeInformation = 2;

export const TOKEN_QUERY = 0x0008;
export const TOKEN_DUPLICATE = 0x0002;
export const TOKEN_IMPERSONATE = 0x0004;
export const TokenUser = 1;
export const SecurityImpersonation = 2;

export const FILE_ALL_ACCESS = 0x001f01ff;
export const FILE_GENERIC_READ = 0x00120089;
export const FILE_GENERIC_WRITE = 0x00120116;
export const FILE_GENERIC_EXECUTE = 0x001200a0;

// Process constants
export const PROCESS_TERMINATE = 0x0001;
export const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
export const STILL_ACTIVE = 259;
export const WAIT_OBJECT_0 = 0x00000000;
export const WAIT_TIMEOUT = 0x00000102;
export const WAIT_FAILED = 0xffffffff;

// Win32 Error Codes
export const ERROR_SUCCESS = 0;
export const ERROR_FILE_NOT_FOUND = 2;
export const ERROR_ACCESS_DENIED = 5;
export const ERROR_NOT_SAME_DEVICE = 17;
export const ERROR_SHARING_VIOLATION = 32;
export const ERROR_FILE_EXISTS = 80;
export const ERROR_INVALID_PARAMETER = 87;
export const ERROR_INSUFFICIENT_BUFFER = 122;
export const ERROR_ALREADY_EXISTS = 183;
export const ERROR_UNABLE_TO_REMOVE_REPLACED = 1175;
export const ERROR_UNABLE_TO_MOVE_REPLACEMENT = 1176;
export const ERROR_UNABLE_TO_MOVE_REPLACEMENT_2 = 1177;

export const SYSTEM_SID_STRING = "S-1-5-18";

export interface Win32Bindings {
  readonly koffi: typeof import("koffi");
  readonly kernel32: {
    GetLastError: () => number;
    CreateFileW: (
      lpFileName: string,
      dwDesiredAccess: number,
      dwShareMode: number,
      lpSecurityAttributes: unknown,
      dwCreationDisposition: number,
      dwFlagsAndAttributes: number,
      hTemplateFile: unknown
    ) => unknown;
    CloseHandle: (hObject: unknown) => boolean;
    GetFinalPathNameByHandleW: (
      hFile: unknown,
      lpszFilePath: Buffer,
      cchFilePath: number,
      dwFlags: number
    ) => number;
    GetFileInformationByHandle: (hFile: unknown, lpFileInformation: Record<string, unknown>) => boolean;
    GetFileAttributesW: (lpFileName: string) => number;
    MoveFileExW: (lpExistingFileName: string, lpNewFileName: string, dwFlags: number) => boolean;
    ReplaceFileW: (
      lpReplacedFileName: string,
      lpReplacementFileName: string,
      lpBackupFileName: string | null,
      dwReplaceFlags: number,
      lpExclude: unknown,
      lpReserved: unknown
    ) => boolean;
    LocalFree: (hMem: unknown) => unknown;
    GetCurrentProcess: () => unknown;
    OpenProcess: (dwDesiredAccess: number, bInheritHandle: boolean, dwProcessId: number) => unknown;
    GetProcessTimes: (
      hProcess: unknown,
      lpCreationTime: Record<string, unknown>,
      lpExitTime: Record<string, unknown>,
      lpKernelTime: Record<string, unknown>,
      lpUserTime: Record<string, unknown>
    ) => boolean;
    TerminateProcess: (hProcess: unknown, uExitCode: number) => boolean;
    WaitForSingleObject: (hHandle: unknown, dwMilliseconds: number) => number;
    GetExitCodeProcess: (hProcess: unknown, lpExitCode: [number]) => boolean;
  };
  readonly advapi32: {
    GetSecurityInfo: (
      handle: unknown,
      ObjectType: number,
      SecurityInfo: number,
      ppsidOwner: unknown[],
      ppsidGroup: unknown[] | null,
      ppDacl: unknown[],
      ppSacl: unknown[] | null,
      ppSecurityDescriptor: unknown[]
    ) => number;
    SetSecurityInfo: (
      handle: unknown,
      ObjectType: number,
      SecurityInfo: number,
      psidOwner: unknown,
      psidGroup: unknown,
      pDacl: unknown,
      pSacl: unknown
    ) => number;
    GetSecurityDescriptorControl: (
      pSecurityDescriptor: unknown,
      pControl: [number],
      lpdwRevision: [number]
    ) => boolean;
    GetAclInformation: (
      pAcl: unknown,
      pAclInformation: Record<string, unknown>,
      nAclInformationLength: number,
      dwAclInformationClass: number
    ) => boolean;
    GetAce: (pAcl: unknown, dwAceIndex: number, pAce: unknown[]) => boolean;
    IsValidSid: (pSid: unknown) => boolean;
    GetLengthSid: (pSid: unknown) => number;
    EqualSid: (pSid1: unknown, pSid2: unknown) => boolean;
    ConvertStringSidToSidW: (StringSid: string, Sid: unknown[]) => boolean;
    ConvertSidToStringSidW: (Sid: unknown, StringSid: unknown[]) => boolean;
    InitializeAcl: (pAcl: Buffer, nAclLength: number, dwAclRevision: number) => boolean;
    AddAccessAllowedAce: (
      pAcl: Buffer,
      dwAclRevision: number,
      AccessMask: number,
      pSid: unknown
    ) => boolean;
    OpenProcessToken: (
      ProcessHandle: unknown,
      DesiredAccess: number,
      TokenHandle: unknown[]
    ) => boolean;
    GetTokenInformation: (
      TokenHandle: unknown,
      TokenInformationClass: number,
      TokenInformation: Buffer | null,
      TokenInformationLength: number,
      ReturnLength: [number]
    ) => boolean;
    DuplicateToken: (
      ExistingTokenHandle: unknown,
      ImpersonationLevel: number,
      DuplicateTokenHandle: unknown[]
    ) => boolean;
    AccessCheck: (
      pSecurityDescriptor: unknown,
      ClientToken: unknown,
      DesiredAccess: number,
      GenericMapping: Record<string, number>,
      PrivilegeSet: Buffer,
      PrivilegeSetLength: [number],
      GrantedAccess: [number],
      AccessStatus: [boolean]
    ) => boolean;
  };
  readonly structs: {
    FILETIME: unknown;
    BY_HANDLE_FILE_INFORMATION: unknown;
    ACL_SIZE_INFORMATION: unknown;
    ACE_HEADER: unknown;
    ACCESS_ALLOWED_ACE: unknown;
    GENERIC_MAPPING: unknown;
  };
}

let cachedBindings: Win32Bindings | null = null;

export function isInvalidHandle(koffi: typeof import("koffi"), handle: unknown): boolean {
  if (handle === null || handle === undefined) {
    return true;
  }
  const addr = koffi.address(handle);
  return addr === 0n || addr === INVALID_HANDLE_VALUE_ADDR;
}

export function getWin32Bindings(): Win32Bindings {
  if (process.platform !== "win32") {
    throw new Error("Win32 FFI bindings are only available on Windows.");
  }
  if (cachedBindings) {
    return cachedBindings;
  }

  const require = createRequire(import.meta.url);
  const koffi = require("koffi") as typeof import("koffi");

  const FILETIME = koffi.struct("FILETIME", {
    dwLowDateTime: "uint32",
    dwHighDateTime: "uint32"
  });

  const BY_HANDLE_FILE_INFORMATION = koffi.struct("BY_HANDLE_FILE_INFORMATION", {
    dwFileAttributes: "uint32",
    ftCreationTime: FILETIME,
    ftLastAccessTime: FILETIME,
    ftLastWriteTime: FILETIME,
    dwVolumeSerialNumber: "uint32",
    nFileSizeHigh: "uint32",
    nFileSizeLow: "uint32",
    nNumberOfLinks: "uint32",
    nFileIndexHigh: "uint32",
    nFileIndexLow: "uint32"
  });

  const ACL_SIZE_INFORMATION = koffi.struct("ACL_SIZE_INFORMATION", {
    AceCount: "uint32",
    AclBytesInUse: "uint32",
    AclBytesFree: "uint32"
  });

  const ACE_HEADER = koffi.struct("ACE_HEADER", {
    AceType: "uint8",
    AceFlags: "uint8",
    AceSize: "uint16"
  });

  const ACCESS_ALLOWED_ACE = koffi.struct("ACCESS_ALLOWED_ACE", {
    Header: ACE_HEADER,
    Mask: "uint32",
    SidStart: "uint32"
  });

  const GENERIC_MAPPING = koffi.struct("GENERIC_MAPPING", {
    GenericRead: "uint32",
    GenericWrite: "uint32",
    GenericExecute: "uint32",
    GenericAll: "uint32"
  });

  const k32 = koffi.load("kernel32.dll");
  const adv32 = koffi.load("advapi32.dll");

  const kernel32 = {
    GetLastError: k32.func("uint32 __stdcall GetLastError()"),
    CreateFileW: k32.func(
      "void* __stdcall CreateFileW(str16 lpFileName, uint32 dwDesiredAccess, uint32 dwShareMode, void* lpSecurityAttributes, uint32 dwCreationDisposition, uint32 dwFlagsAndAttributes, void* hTemplateFile)"
    ),
    CloseHandle: k32.func("bool __stdcall CloseHandle(void* hObject)"),
    GetFinalPathNameByHandleW: k32.func(
      "uint32 __stdcall GetFinalPathNameByHandleW(void* hFile, _Out_ uint8* lpszFilePath, uint32 cchFilePath, uint32 dwFlags)"
    ),
    GetFileInformationByHandle: k32.func(
      "bool __stdcall GetFileInformationByHandle(void* hFile, _Out_ BY_HANDLE_FILE_INFORMATION* lpFileInformation)"
    ),
    GetFileAttributesW: k32.func("uint32 __stdcall GetFileAttributesW(str16 lpFileName)"),
    MoveFileExW: k32.func(
      "bool __stdcall MoveFileExW(str16 lpExistingFileName, str16 lpNewFileName, uint32 dwFlags)"
    ),
    ReplaceFileW: k32.func(
      "bool __stdcall ReplaceFileW(str16 lpReplacedFileName, str16 lpReplacementFileName, str16 lpBackupFileName, uint32 dwReplaceFlags, void* lpExclude, void* lpReserved)"
    ),
    LocalFree: k32.func("void* __stdcall LocalFree(void* hMem)"),
    GetCurrentProcess: k32.func("void* __stdcall GetCurrentProcess()"),
    OpenProcess: k32.func(
      "void* __stdcall OpenProcess(uint32 dwDesiredAccess, bool bInheritHandle, uint32 dwProcessId)"
    ),
    GetProcessTimes: k32.func(
      "bool __stdcall GetProcessTimes(void* hProcess, _Out_ FILETIME* lpCreationTime, _Out_ FILETIME* lpExitTime, _Out_ FILETIME* lpKernelTime, _Out_ FILETIME* lpUserTime)"
    ),
    TerminateProcess: k32.func("bool __stdcall TerminateProcess(void* hProcess, uint32 uExitCode)"),
    WaitForSingleObject: k32.func(
      "uint32 __stdcall WaitForSingleObject(void* hHandle, uint32 dwMilliseconds)"
    ),
    GetExitCodeProcess: k32.func(
      "bool __stdcall GetExitCodeProcess(void* hProcess, _Out_ uint32* lpExitCode)"
    )
  };

  const advapi32 = {
    GetSecurityInfo: adv32.func(
      "uint32 __stdcall GetSecurityInfo(void* handle, uint32 ObjectType, uint32 SecurityInfo, _Out_ void** ppsidOwner, _Out_ void** ppsidGroup, _Out_ void** ppDacl, _Out_ void** ppSacl, _Out_ void** ppSecurityDescriptor)"
    ),
    SetSecurityInfo: adv32.func(
      "uint32 __stdcall SetSecurityInfo(void* handle, uint32 ObjectType, uint32 SecurityInfo, void* psidOwner, void* psidGroup, void* pDacl, void* pSacl)"
    ),
    GetSecurityDescriptorControl: adv32.func(
      "bool __stdcall GetSecurityDescriptorControl(void* pSecurityDescriptor, _Out_ uint16* pControl, _Out_ uint32* lpdwRevision)"
    ),
    GetAclInformation: adv32.func(
      "bool __stdcall GetAclInformation(void* pAcl, _Out_ ACL_SIZE_INFORMATION* pAclInformation, uint32 nAclInformationLength, uint32 dwAclInformationClass)"
    ),
    GetAce: adv32.func("bool __stdcall GetAce(void* pAcl, uint32 dwAceIndex, _Out_ void** pAce)"),
    IsValidSid: adv32.func("bool __stdcall IsValidSid(void* pSid)"),
    GetLengthSid: adv32.func("uint32 __stdcall GetLengthSid(void* pSid)"),
    EqualSid: adv32.func("bool __stdcall EqualSid(void* pSid1, void* pSid2)"),
    ConvertStringSidToSidW: adv32.func(
      "bool __stdcall ConvertStringSidToSidW(str16 StringSid, _Out_ void** Sid)"
    ),
    ConvertSidToStringSidW: adv32.func(
      "bool __stdcall ConvertSidToStringSidW(void* Sid, _Out_ void** StringSid)"
    ),
    InitializeAcl: adv32.func(
      "bool __stdcall InitializeAcl(_Out_ uint8* pAcl, uint32 nAclLength, uint32 dwAclRevision)"
    ),
    AddAccessAllowedAce: adv32.func(
      "bool __stdcall AddAccessAllowedAce(_Inout_ uint8* pAcl, uint32 dwAclRevision, uint32 AccessMask, void* pSid)"
    ),
    OpenProcessToken: adv32.func(
      "bool __stdcall OpenProcessToken(void* ProcessHandle, uint32 DesiredAccess, _Out_ void** TokenHandle)"
    ),
    GetTokenInformation: adv32.func(
      "bool __stdcall GetTokenInformation(void* TokenHandle, uint32 TokenInformationClass, _Out_ uint8* TokenInformation, uint32 TokenInformationLength, _Out_ uint32* ReturnLength)"
    ),
    DuplicateToken: adv32.func(
      "bool __stdcall DuplicateToken(void* ExistingTokenHandle, uint32 ImpersonationLevel, _Out_ void** DuplicateTokenHandle)"
    ),
    AccessCheck: adv32.func(
      "bool __stdcall AccessCheck(void* pSecurityDescriptor, void* ClientToken, uint32 DesiredAccess, GENERIC_MAPPING* GenericMapping, _Out_ uint8* PrivilegeSet, _Inout_ uint32* PrivilegeSetLength, _Out_ uint32* GrantedAccess, _Out_ bool* AccessStatus)"
    )
  };

  cachedBindings = {
    koffi,
    kernel32,
    advapi32,
    structs: {
      FILETIME,
      BY_HANDLE_FILE_INFORMATION,
      ACL_SIZE_INFORMATION,
      ACE_HEADER,
      ACCESS_ALLOWED_ACE,
      GENERIC_MAPPING
    }
  };

  return cachedBindings;
}

