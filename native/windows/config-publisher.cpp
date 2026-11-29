#if (defined(CONFIG_PUBLISHER_EXPECT_X64) + defined(CONFIG_PUBLISHER_EXPECT_ARM64) + \
     defined(CONFIG_PUBLISHER_EXPECT_X86)) != 1
#error Select exactly one publisher architecture.
#endif
#if defined(CONFIG_PUBLISHER_EXPECT_X64) && \
    (!(defined(_M_X64) || defined(__x86_64__)) || defined(_M_ARM64EC))
#error Publisher target architecture does not match x64.
#endif
#if defined(CONFIG_PUBLISHER_EXPECT_ARM64) && \
    (!(defined(_M_ARM64) || defined(__aarch64__)) || defined(_M_ARM64EC))
#error Publisher target architecture does not match arm64.
#endif
#if defined(CONFIG_PUBLISHER_EXPECT_X86) && !(defined(_M_IX86) || defined(__i386__))
#error Publisher target architecture does not match x86.
#endif

#include <windows.h>
#include <aclapi.h>
#include <bcrypt.h>
#include <rpc.h>
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
#include <sddl.h>
#endif

#include <array>
#include <cstddef>
#include <cstdio>
#include <cstring>
#include <cwchar>
#include <string>
#include <utility>
#include <vector>

namespace {

struct Handle {
  HANDLE value = INVALID_HANDLE_VALUE;
  ~Handle() { close(); }
  Handle() = default;
  Handle(const Handle &) = delete;
  Handle &operator=(const Handle &) = delete;
  Handle(Handle &&other) noexcept : value(other.value) {
    other.value = INVALID_HANDLE_VALUE;
  }
  Handle &operator=(Handle &&other) noexcept {
    if (this != &other) {
      close();
      value = other.value;
      other.value = INVALID_HANDLE_VALUE;
    }
    return *this;
  }
  void close() {
    if (value != INVALID_HANDLE_VALUE && value != nullptr) CloseHandle(value);
    value = INVALID_HANDLE_VALUE;
  }
  bool valid() const { return value != INVALID_HANDLE_VALUE && value != nullptr; }
};

struct Security {
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  PSID owner = nullptr;
  PSID group = nullptr;
  PACL dacl = nullptr;
  PACL sacl = nullptr;
  SECURITY_DESCRIPTOR_CONTROL control = 0;
  ~Security() { if (descriptor) LocalFree(descriptor); }
  Security(const Security &) = delete;
  Security &operator=(const Security &) = delete;
  Security() = default;

  bool read(HANDLE file, bool includeAccessSacl = false) {
    if (descriptor) LocalFree(descriptor);
    descriptor = nullptr;
    owner = group = nullptr;
    dacl = sacl = nullptr;
    SECURITY_INFORMATION fields = OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION |
        DACL_SECURITY_INFORMATION;
    if (includeAccessSacl) {
      fields |= LABEL_SECURITY_INFORMATION | ATTRIBUTE_SECURITY_INFORMATION |
          SCOPE_SECURITY_INFORMATION | PROCESS_TRUST_LABEL_SECURITY_INFORMATION |
          ACCESS_FILTER_SECURITY_INFORMATION;
    }
    if (GetSecurityInfo(file, SE_FILE_OBJECT, fields, &owner, &group, &dacl, &sacl,
                        &descriptor) != ERROR_SUCCESS) return false;
    DWORD revision = 0;
    return GetSecurityDescriptorControl(descriptor, &control, &revision) != FALSE;
  }
};

bool sameAcl(const ACL *left, const ACL *right) {
  if (!left || !right) return left == right;
  return left->AclSize == right->AclSize &&
      std::memcmp(left, right, left->AclSize) == 0;
}

bool auditOnlyAce(BYTE type) {
  return type == SYSTEM_AUDIT_ACE_TYPE || type == SYSTEM_AUDIT_OBJECT_ACE_TYPE ||
      type == SYSTEM_AUDIT_CALLBACK_ACE_TYPE ||
      type == SYSTEM_AUDIT_CALLBACK_OBJECT_ACE_TYPE;
}

bool getAce(const ACL *acl, DWORD index, void **ace) {
  // Win32 declares GetAce with a mutable PACL even though it only reads the ACL.
  return GetAce(const_cast<PACL>(acl), index, ace) != FALSE;
}

const char *aclMismatch(const ACL *left, const ACL *right) {
  if (!left || !right)
    return left == right ? nullptr : "Staged DACL presence differs from the original";
  // Revision and unused allocation space do not change access when every ACE matches.
  if (left->AceCount != right->AceCount) {
    DWORD originalInherited = 0;
    DWORD stagedInherited = 0;
    for (DWORD index = 0; index < left->AceCount; ++index) {
      void *ace = nullptr;
      if (!getAce(left, index, &ace)) return "Original DACL entries could not be inspected";
      if (reinterpret_cast<ACE_HEADER *>(ace)->AceFlags & INHERITED_ACE) ++originalInherited;
    }
    for (DWORD index = 0; index < right->AceCount; ++index) {
      void *ace = nullptr;
      if (!getAce(right, index, &ace)) return "Staged DACL entries could not be inspected";
      if (reinterpret_cast<ACE_HEADER *>(ace)->AceFlags & INHERITED_ACE) ++stagedInherited;
    }
    if (right->AceCount > left->AceCount)
      return stagedInherited > originalInherited
          ? "Staged DACL has additional inherited ACEs"
          : "Staged DACL has additional explicit ACEs";
    return originalInherited > stagedInherited
        ? "Staged DACL is missing inherited ACEs"
        : "Staged DACL is missing explicit ACEs";
  }
  for (DWORD index = 0; index < left->AceCount; ++index) {
    void *leftAce = nullptr;
    void *rightAce = nullptr;
    if (!getAce(left, index, &leftAce) || !getAce(right, index, &rightAce))
      return "Staged DACL entries could not be inspected";
    const auto *leftHeader = reinterpret_cast<ACE_HEADER *>(leftAce);
    const auto *rightHeader = reinterpret_cast<ACE_HEADER *>(rightAce);
    if (leftHeader->AceType != rightHeader->AceType)
      return "Staged DACL entry type differs from the original";
    if (leftHeader->AceFlags != rightHeader->AceFlags)
      return "Staged DACL inheritance flags differ from the original";
    if (leftHeader->AceSize != rightHeader->AceSize)
      return "Staged DACL entry size differs from the original";
    if (std::memcmp(leftAce, rightAce, leftHeader->AceSize) != 0)
      return "Staged DACL access entry differs from the original";
  }
  return nullptr;
}

bool sameAccessSacl(const ACL *left, const ACL *right) {
  DWORD leftIndex = 0;
  DWORD rightIndex = 0;
  for (;;) {
    void *leftAce = nullptr;
    void *rightAce = nullptr;
    while (left && leftIndex < left->AceCount) {
      if (!getAce(left, leftIndex++, &leftAce)) return false;
      if (!auditOnlyAce(reinterpret_cast<ACE_HEADER *>(leftAce)->AceType)) break;
      leftAce = nullptr;
    }
    while (right && rightIndex < right->AceCount) {
      if (!getAce(right, rightIndex++, &rightAce)) return false;
      if (!auditOnlyAce(reinterpret_cast<ACE_HEADER *>(rightAce)->AceType)) break;
      rightAce = nullptr;
    }
    if (!leftAce || !rightAce) return leftAce == rightAce;
    const auto *leftHeader = reinterpret_cast<ACE_HEADER *>(leftAce);
    const auto *rightHeader = reinterpret_cast<ACE_HEADER *>(rightAce);
    if (leftHeader->AceSize != rightHeader->AceSize ||
        std::memcmp(leftAce, rightAce, leftHeader->AceSize) != 0) return false;
  }
}

bool hasAccessSacl(const ACL *sacl) {
  if (!sacl) return false;
  for (DWORD index = 0; index < sacl->AceCount; ++index) {
    void *ace = nullptr;
    if (!getAce(sacl, index, &ace)) return true;
    if (!auditOnlyAce(reinterpret_cast<ACE_HEADER *>(ace)->AceType)) return true;
  }
  return false;
}

bool daclControlFlagsMismatch(const Security &left, const Security &right,
                              bool allowAutoInheritedStatus = false) {
  constexpr SECURITY_DESCRIPTOR_CONTROL daclMask = static_cast<SECURITY_DESCRIPTOR_CONTROL>(
      SE_OWNER_DEFAULTED | SE_GROUP_DEFAULTED | SE_DACL_PRESENT | SE_DACL_DEFAULTED |
      SE_DACL_PROTECTED | SE_DACL_AUTO_INHERITED | SE_DACL_AUTO_INHERIT_REQ);
  const auto difference = static_cast<SECURITY_DESCRIPTOR_CONTROL>(
      (left.control ^ right.control) & daclMask);
  // Windows may set AUTO_INHERITED when it finalizes an unprotected inherited DACL.
  const bool autoInheritedStatus = allowAutoInheritedStatus &&
      difference == SE_DACL_AUTO_INHERITED &&
      !(left.control & (SE_DACL_PROTECTED | SE_DACL_AUTO_INHERITED)) &&
      (right.control & SE_DACL_AUTO_INHERITED);
  return difference && !autoInheritedStatus;
}

const char *securityMismatch(const Security &left, const Security &right,
                             bool allowAutoInheritedStatus = false) {
  if (!left.owner || !right.owner) return "Security owner could not be inspected";
  if (!EqualSid(left.owner, right.owner)) return "Security owner differs from the original";
  if (!left.group || !right.group) return "Security group could not be inspected";
  if (!EqualSid(left.group, right.group)) return "Security group differs from the original";
  if (const char *daclDifference = aclMismatch(left.dacl, right.dacl))
    return daclDifference;
  if (!sameAccessSacl(left.sacl, right.sacl))
    return "Security access-control SACL fields differ from the original";
  constexpr SECURITY_DESCRIPTOR_CONTROL saclMask = static_cast<SECURITY_DESCRIPTOR_CONTROL>(
      SE_SACL_PROTECTED | SE_SACL_AUTO_INHERITED | SE_SACL_AUTO_INHERIT_REQ);
  if (daclControlFlagsMismatch(left, right, allowAutoInheritedStatus))
    return "Security DACL control flags differ from the original";
  if ((hasAccessSacl(left.sacl) || hasAccessSacl(right.sacl)) &&
      (left.control & saclMask) != (right.control & saclMask))
    return "Security SACL control flags differ from the original";
  return nullptr;
}

bool sameSecurity(const Security &left, const Security &right) {
  return securityMismatch(left, right) == nullptr;
}

bool presentSaclFields(const Security &security, SECURITY_INFORMATION &fields) {
  fields = 0;
  if (!security.sacl) return true;
  for (DWORD index = 0; index < security.sacl->AceCount; ++index) {
    void *ace = nullptr;
    if (!GetAce(security.sacl, index, &ace)) return false;
    switch (reinterpret_cast<ACE_HEADER *>(ace)->AceType) {
      case SYSTEM_MANDATORY_LABEL_ACE_TYPE: fields |= LABEL_SECURITY_INFORMATION; break;
      case SYSTEM_RESOURCE_ATTRIBUTE_ACE_TYPE: fields |= ATTRIBUTE_SECURITY_INFORMATION; break;
      case SYSTEM_SCOPED_POLICY_ID_ACE_TYPE: fields |= SCOPE_SECURITY_INFORMATION; break;
      case SYSTEM_PROCESS_TRUST_LABEL_ACE_TYPE:
        fields |= PROCESS_TRUST_LABEL_SECURITY_INFORMATION;
        break;
      case SYSTEM_ACCESS_FILTER_ACE_TYPE: fields |= ACCESS_FILTER_SECURITY_INFORMATION; break;
      case SYSTEM_AUDIT_ACE_TYPE:
      case SYSTEM_AUDIT_OBJECT_ACE_TYPE:
      case SYSTEM_AUDIT_CALLBACK_ACE_TYPE:
      case SYSTEM_AUDIT_CALLBACK_OBJECT_ACE_TYPE:
        // Audit-only ACEs are outside the publication preservation contract.
        break;
      // An unrecognized ACE here cannot be copied with a verified field selector.
      default: return false;
    }
  }
  return true;
}

#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
bool hasTestFault(const char *expected) {
  char fault[64] = {};
  const DWORD faultLength = GetEnvironmentVariableA("GPT_REPO_CONFIG_PUBLISHER_TEST_FAULT",
      fault, sizeof(fault));
  return faultLength < sizeof(fault) && std::strcmp(fault, expected) == 0;
}
#endif

struct SecurityPrivilege {
  Handle token;
  TOKEN_PRIVILEGES previous{};
  DWORD previousSize = sizeof(previous);
  bool enabled = false;
  ~SecurityPrivilege() {
    if (enabled) AdjustTokenPrivileges(token.value, FALSE, &previous, 0, nullptr, nullptr);
  }
  bool enable() {
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
    if (enabled && hasTestFault("security-privilege-unavailable")) return false;
#endif
    if (enabled) return true;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY,
                          &token.value)) return false;
    TOKEN_PRIVILEGES request{};
    request.PrivilegeCount = 1;
    if (!LookupPrivilegeValueW(nullptr, SE_SECURITY_NAME, &request.Privileges[0].Luid))
      return false;
    request.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
    if (!AdjustTokenPrivileges(token.value, FALSE, &request, previousSize,
                               &previous, &previousSize)) return false;
    const DWORD privilegeStatus = GetLastError();
    if (privilegeStatus == ERROR_NOT_ALL_ASSIGNED) return false;
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
    if (hasTestFault("security-privilege-unavailable")) {
      AdjustTokenPrivileges(token.value, FALSE, &previous, 0, nullptr, nullptr);
      return false;
    }
#endif
    enabled = true;
    return true;
  }
};

using FileDigest = std::array<BYTE, 32>;

bool digestFile(HANDLE file, FileDigest &digest) {
  BCRYPT_ALG_HANDLE algorithm = nullptr;
  BCRYPT_HASH_HANDLE hash = nullptr;
  std::vector<BYTE> hashObject;
  DWORD objectLength = 0;
  DWORD digestLength = 0;
  DWORD returned = 0;
  bool success = false;
  LARGE_INTEGER start{};
  if (!SetFilePointerEx(file, start, nullptr, FILE_BEGIN)) return false;
  if (BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0) != 0)
    return false;
  if (BCryptGetProperty(algorithm, BCRYPT_OBJECT_LENGTH,
                        reinterpret_cast<PUCHAR>(&objectLength), sizeof(objectLength),
                        &returned, 0) != 0 ||
      BCryptGetProperty(algorithm, BCRYPT_HASH_LENGTH,
                        reinterpret_cast<PUCHAR>(&digestLength), sizeof(digestLength),
                        &returned, 0) != 0 || digestLength != digest.size()) {
    BCryptCloseAlgorithmProvider(algorithm, 0);
    return false;
  }
  hashObject.resize(objectLength);
  if (BCryptCreateHash(algorithm, &hash, hashObject.data(), objectLength,
                       nullptr, 0, 0) != 0) {
    BCryptCloseAlgorithmProvider(algorithm, 0);
    return false;
  }
  BYTE buffer[65536];
  success = true;
  for (;;) {
    DWORD received = 0;
    if (!ReadFile(file, buffer, sizeof(buffer), &received, nullptr)) {
      success = false;
      break;
    }
    if (received == 0) break;
    if (BCryptHashData(hash, buffer, received, 0) != 0) {
      success = false;
      break;
    }
  }
  if (success && BCryptFinishHash(hash, digest.data(), static_cast<ULONG>(digest.size()), 0) != 0)
    success = false;
  BCryptDestroyHash(hash);
  BCryptCloseAlgorithmProvider(algorithm, 0);
  return success;
}

// Inherit-only ACEs preserve the target file's stored inherited entries for staging.
// They do not grant access to the staging directory itself.
struct PrivateSecurity {
  std::vector<BYTE> tokenUser;
  std::vector<BYTE> ownerAclBytes;
  std::vector<BYTE> directoryAclBytes;
  SECURITY_DESCRIPTOR directoryDescriptor{};
  SECURITY_DESCRIPTOR newFileDescriptor{};
  SECURITY_ATTRIBUTES directoryAttributes{};
  SECURITY_ATTRIBUTES newFileAttributes{};

  bool configure(SECURITY_DESCRIPTOR &descriptor, PACL acl, bool protectedDacl) {
    auto *user = reinterpret_cast<TOKEN_USER *>(tokenUser.data());
    if (!InitializeSecurityDescriptor(&descriptor, SECURITY_DESCRIPTOR_REVISION) ||
        !SetSecurityDescriptorOwner(&descriptor, user->User.Sid, FALSE) ||
        !SetSecurityDescriptorDacl(&descriptor, TRUE, acl, FALSE)) return false;
    return !protectedDacl || SetSecurityDescriptorControl(&descriptor,
        SE_DACL_PROTECTED, SE_DACL_PROTECTED) != FALSE;
  }

  bool initialize(const ACL *inheritedFileDacl) {
    Handle token;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token.value)) return false;
    DWORD size = 0;
    GetTokenInformation(token.value, TokenUser, nullptr, 0, &size);
    if (GetLastError() != ERROR_INSUFFICIENT_BUFFER) return false;
    tokenUser.resize(size);
    if (!GetTokenInformation(token.value, TokenUser, tokenUser.data(), size, &size)) return false;
    auto *user = reinterpret_cast<TOKEN_USER *>(tokenUser.data());
    const size_t ownerSize = sizeof(ACL) + sizeof(ACCESS_ALLOWED_ACE) - sizeof(DWORD) +
                             GetLengthSid(user->User.Sid);
    size_t directorySize = ownerSize;
    if (inheritedFileDacl) {
      for (DWORD index = 0; index < inheritedFileDacl->AceCount; ++index) {
        void *ace = nullptr;
        if (!getAce(inheritedFileDacl, index, &ace)) return false;
        if (reinterpret_cast<ACE_HEADER *>(ace)->AceFlags & INHERITED_ACE)
          directorySize += reinterpret_cast<ACE_HEADER *>(ace)->AceSize;
      }
    }
    if (directorySize > MAXWORD) return false;
    ownerAclBytes.resize(ownerSize);
    directoryAclBytes.resize(directorySize);
    auto *ownerAcl = reinterpret_cast<PACL>(ownerAclBytes.data());
    auto *directoryAcl = reinterpret_cast<PACL>(directoryAclBytes.data());
    const DWORD directoryRevision = inheritedFileDacl
        ? inheritedFileDacl->AclRevision : ACL_REVISION;
    // Keep the file-only ACL at the basic revision so publication can preserve the target revision.
    if (!InitializeAcl(ownerAcl, static_cast<DWORD>(ownerSize), ACL_REVISION) ||
        !AddAccessAllowedAce(ownerAcl, ACL_REVISION, FILE_ALL_ACCESS, user->User.Sid) ||
        !InitializeAcl(directoryAcl, static_cast<DWORD>(directorySize), directoryRevision) ||
        !AddAccessAllowedAce(directoryAcl, directoryRevision, FILE_ALL_ACCESS,
                             user->User.Sid)) return false;
    if (inheritedFileDacl) {
      for (DWORD index = 0; index < inheritedFileDacl->AceCount; ++index) {
        void *ace = nullptr;
        if (!getAce(inheritedFileDacl, index, &ace)) return false;
        const auto *header = reinterpret_cast<ACE_HEADER *>(ace);
        if (!(header->AceFlags & INHERITED_ACE)) continue;
        std::vector<BYTE> copied(header->AceSize);
        std::memcpy(copied.data(), ace, copied.size());
        auto *copyHeader = reinterpret_cast<ACE_HEADER *>(copied.data());
        copyHeader->AceFlags = static_cast<BYTE>(
            (copyHeader->AceFlags | OBJECT_INHERIT_ACE | INHERIT_ONLY_ACE) & ~INHERITED_ACE);
        if (!AddAce(directoryAcl, directoryRevision, MAXDWORD,
                    copied.data(), static_cast<DWORD>(copied.size()))) return false;
      }
    }
    if (!configure(directoryDescriptor, directoryAcl, true) ||
        !configure(newFileDescriptor, ownerAcl, true)) return false;
    directoryAttributes = {sizeof(SECURITY_ATTRIBUTES), &directoryDescriptor, FALSE};
    newFileAttributes = {sizeof(SECURITY_ATTRIBUTES), &newFileDescriptor, FALSE};
    return true;
  }

  bool verify(HANDLE file, bool directory, bool newFile = false) const {
    Security actual;
    if (!actual.read(file) || !actual.owner || !EqualSid(actual.owner,
          reinterpret_cast<const TOKEN_USER *>(tokenUser.data())->User.Sid) ||
        !actual.dacl) return false;
    if (!directory && !newFile) return !(actual.control & SE_DACL_PROTECTED);
    const auto *expected = reinterpret_cast<const ACL *>(
        directory ? directoryAclBytes.data() : ownerAclBytes.data());
    return (actual.control & SE_DACL_PROTECTED) && sameAcl(actual.dacl, expected);
  }

  bool protectStage(HANDLE file) const {
    const auto *user = reinterpret_cast<const TOKEN_USER *>(tokenUser.data());
    const auto *ownerAcl = reinterpret_cast<const ACL *>(ownerAclBytes.data());
    return SetSecurityInfo(file, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION |
        DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
        user->User.Sid, nullptr, const_cast<PACL>(ownerAcl), nullptr) == ERROR_SUCCESS &&
        verify(file, false, true);
  }
};

bool markStageForDeletion(HANDLE file) {
  FILE_DISPOSITION_INFO disposition{TRUE};
  return SetFileInformationByHandle(file, FileDispositionInfo, &disposition,
                                    sizeof(disposition)) != FALSE;
}

struct StageCleanup {
  bool removed;
  bool ownerOnly;
};

StageCleanup cleanupStage(Handle &stage, Handle &stageDirectoryHandle,
                          const std::wstring &stagePath,
                          const std::wstring &stageDirectory,
                          const PrivateSecurity &security) {
  bool ownerOnly = false;
  bool fileRemoved = false;
  if (stage.valid()) {
    ownerOnly = security.protectStage(stage.value);
    fileRemoved = markStageForDeletion(stage.value);
    stage.close();
  }
  if (!fileRemoved) fileRemoved = DeleteFileW(stagePath.c_str()) != FALSE;
  stageDirectoryHandle.close();
  const bool directoryRemoved = RemoveDirectoryW(stageDirectory.c_str()) != FALSE;
  return {fileRemoved && directoryRemoved, ownerOnly};
}

bool fileId(HANDLE file, FILE_ID_INFO &id) {
  return GetFileInformationByHandleEx(file, FileIdInfo, &id, sizeof(id)) != FALSE;
}

bool sameId(const FILE_ID_INFO &left, const FILE_ID_INFO &right) {
  return left.VolumeSerialNumber == right.VolumeSerialNumber &&
      std::memcmp(&left.FileId, &right.FileId, sizeof(left.FileId)) == 0;
}

bool eligiblePath(const std::wstring &path, std::wstring &parent, std::wstring &name) {
  if (path.size() < 4 || (!(path[0] >= L'A' && path[0] <= L'Z') &&
                          !(path[0] >= L'a' && path[0] <= L'z'))) return false;
  if (path[1] != L':' || path[2] != L'\\') return false;
  const size_t last = path.find_last_of(L'\\');
  if (last == std::wstring::npos || last == path.size() - 1) return false;
  for (size_t start = 3; start < path.size();) {
    const size_t end = path.find(L'\\', start);
    const auto component = path.substr(start, end == std::wstring::npos ? end : end - start);
    if (component.empty() || component == L"." || component == L".." ||
        component.back() == L'.' || component.back() == L' ' ||
        component.find(L':') != std::wstring::npos ||
        component.find(L'/') != std::wstring::npos) return false;
    if (end == std::wstring::npos) break;
    start = end + 1;
  }
  parent = path.substr(0, last == 2 ? 3 : last);
  name = path.substr(last + 1);
  return true;
}

std::wstring childPath(const std::wstring &directory, const std::wstring &name) {
  return directory + (directory.back() == L'\\' ? L"" : L"\\") + name;
}

bool canonicalDirectory(HANDLE directory, std::wstring &canonical) {
  const DWORD size = GetFinalPathNameByHandleW(directory, nullptr, 0,
                                              FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (!size) return false;
  std::vector<wchar_t> buffer(static_cast<size_t>(size) + 1);
  const DWORD actual = GetFinalPathNameByHandleW(directory, buffer.data(),
      static_cast<DWORD>(buffer.size()), FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (!actual || actual >= buffer.size()) return false;
  canonical.assign(buffer.data(), actual);
  return canonical.size() >= 7 && canonical.compare(0, 4, L"\\\\?\\") == 0 &&
      canonical[5] == L':' && canonical[6] == L'\\';
}

bool localNtfs(HANDLE directory, const std::wstring &canonical) {
  const std::wstring root = canonical.substr(4, 3);
  if (GetDriveTypeW(root.c_str()) != DRIVE_FIXED) return false;
  wchar_t fileSystem[MAX_PATH] = {};
  return GetVolumeInformationByHandleW(directory, nullptr, 0, nullptr, nullptr,
      nullptr, fileSystem, MAX_PATH) && _wcsicmp(fileSystem, L"NTFS") == 0;
}

bool validDirectory(HANDLE directory, bool rejectReparse, std::wstring &canonical) {
  FILE_ATTRIBUTE_TAG_INFO info{};
  return GetFileInformationByHandleEx(directory, FileAttributeTagInfo, &info,
      sizeof(info)) && (info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) &&
      (!rejectReparse || !(info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) &&
      canonicalDirectory(directory, canonical) && localNtfs(directory, canonical);
}

// Validation checks the nearest existing ancestor. Publication creates only
// missing descendants after confirming that ancestor is on local NTFS.
bool prepareParent(const std::wstring &path, bool createMissing, Handle &parent,
                   std::wstring &canonical, bool &parentExists) {
  std::wstring cursor = path;
  std::vector<std::wstring> missing;
  Handle existing;
  for (;;) {
    existing.value = CreateFileW(cursor.c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS, nullptr);
    if (existing.valid()) {
      if (!validDirectory(existing.value, false, canonical)) return false;
      break;
    }
    const DWORD error = GetLastError();
    if (error != ERROR_FILE_NOT_FOUND && error != ERROR_PATH_NOT_FOUND) return false;
    const size_t slash = cursor.find_last_of(L'\\');
    if (slash == std::wstring::npos || slash < 2 || slash + 1 == cursor.size())
      return false;
    missing.push_back(cursor.substr(slash + 1));
    cursor = cursor.substr(0, slash == 2 ? 3 : slash);
  }
  parentExists = missing.empty();
  if (!createMissing) {
    parent = std::move(existing);
    return true;
  }
  for (auto it = missing.rbegin(); it != missing.rend(); ++it) {
    const std::wstring next = childPath(canonical, *it);
    if (!CreateDirectoryW(next.c_str(), nullptr)) return false;
    Handle created;
    created.value = CreateFileW(next.c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (!created.valid() || !validDirectory(created.value, true, canonical)) return false;
    existing = std::move(created);
  }
  parentExists = true;
  parent = std::move(existing);
  return true;
}

bool regularNonReparse(HANDLE file) {
  FILE_ATTRIBUTE_TAG_INFO info{};
  return GetFileInformationByHandleEx(file, FileAttributeTagInfo, &info, sizeof(info)) &&
      !(info.FileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT |
                               FILE_ATTRIBUTE_READONLY));
}

Handle openTarget(const std::wstring &path, bool needsSecurityPrivilege) {
  Handle file;
  file.value = CreateFileW(path.c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_READ_DATA |
      (needsSecurityPrivilege ? ACCESS_SYSTEM_SECURITY : 0),
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
      FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  return file;
}

Handle openOriginal(const std::wstring &path, bool needsSecurityPrivilege) {
  Handle file;
  file.value = CreateFileW(path.c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_READ_DATA |
      (needsSecurityPrivilege ? ACCESS_SYSTEM_SECURITY : 0),
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
      FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  return file;
}

// Copy the access controls before the rename and verify the staged descriptor.
bool copyExplicitDacl(const ACL *source, std::vector<BYTE> &storage, PACL &copy) {
  copy = nullptr;
  if (!source) return true;
  size_t size = sizeof(ACL);
  for (DWORD index = 0; index < source->AceCount; ++index) {
    void *ace = nullptr;
    if (!getAce(source, index, &ace)) return false;
    const auto *header = reinterpret_cast<ACE_HEADER *>(ace);
    if (!(header->AceFlags & INHERITED_ACE)) size += header->AceSize;
  }
  if (size > MAXWORD || size % sizeof(DWORD) != 0) return false;
  storage.resize(size);
  copy = reinterpret_cast<PACL>(storage.data());
  if (!InitializeAcl(copy, static_cast<DWORD>(size), source->AclRevision)) return false;
  for (DWORD index = 0; index < source->AceCount; ++index) {
    void *ace = nullptr;
    if (!getAce(source, index, &ace)) return false;
    const auto *header = reinterpret_cast<ACE_HEADER *>(ace);
    if (!(header->AceFlags & INHERITED_ACE) &&
        !AddAce(copy, source->AclRevision, MAXDWORD, ace, header->AceSize)) return false;
  }
  return true;
}

bool applyExistingSecurity(HANDLE stage, const Security &original,
                           SECURITY_INFORMATION saclFields,
                           bool preserveSaclInheritance) {
  if (SetSecurityInfo(stage, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION |
      GROUP_SECURITY_INFORMATION, original.owner, original.group, nullptr, nullptr) !=
      ERROR_SUCCESS) return false;
  const bool protectedDacl = (original.control & SE_DACL_PROTECTED) != 0;
  std::vector<BYTE> explicitDaclStorage;
  PACL dacl = original.dacl;
  // Protected DACLs keep their stored ACEs; unprotected DACLs inherit from the staging parent.
  if (!protectedDacl && !copyExplicitDacl(original.dacl, explicitDaclStorage, dacl))
    return false;
  SECURITY_INFORMATION fields = DACL_SECURITY_INFORMATION;
  fields |= protectedDacl ? PROTECTED_DACL_SECURITY_INFORMATION
                          : UNPROTECTED_DACL_SECURITY_INFORMATION;
  if (saclFields) {
    fields |= saclFields;
    if (preserveSaclInheritance) {
      fields |= (original.control & SE_SACL_PROTECTED) ? PROTECTED_SACL_SECURITY_INFORMATION
                                                       : UNPROTECTED_SACL_SECURITY_INFORMATION;
    }
  }
  return SetSecurityInfo(stage, SE_FILE_OBJECT, fields, nullptr, nullptr,
                         dacl, original.sacl) == ERROR_SUCCESS;
}

std::wstring uniqueStageName() {
  UUID uuid{};
  const RPC_STATUS status = UuidCreate(&uuid);
  if (status != RPC_S_OK && status != RPC_S_UUID_LOCAL_ONLY) return L"";
  RPC_WSTR text = nullptr;
  if (UuidToStringW(&uuid, &text) != RPC_S_OK) return L"";
  std::wstring name = L".config-publisher-";
  name += reinterpret_cast<wchar_t *>(text);
  RpcStringFreeW(&text);
  return name;
}

enum class Outcome { ready, published, cleanupWarning, notPublished, indeterminate };
struct Result { Outcome outcome; std::string reason; };

std::string escapeJson(const std::string &value) {
  std::string escaped;
  for (const unsigned char character : value) {
    switch (character) {
      case '"': escaped += "\\\""; break;
      case '\\': escaped += "\\\\"; break;
      case '\b': escaped += "\\b"; break;
      case '\f': escaped += "\\f"; break;
      case '\n': escaped += "\\n"; break;
      case '\r': escaped += "\\r"; break;
      case '\t': escaped += "\\t"; break;
      default:
        if (character < 0x20) {
          char control[7]{};
          std::snprintf(control, sizeof(control), "\\u%04x", character);
          escaped += control;
        } else {
          escaped += static_cast<char>(character);
        }
        break;
    }
  }
  return escaped;
}

#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
std::string utf8(const std::wstring &value) {
  if (value.empty()) return "";
  const int length = WideCharToMultiByte(CP_UTF8, 0, value.data(),
      static_cast<int>(value.size()), nullptr, 0, nullptr, nullptr);
  if (length <= 0) return "";
  std::string converted(static_cast<size_t>(length), '\0');
  WideCharToMultiByte(CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
                      converted.data(), length, nullptr, nullptr);
  return converted;
}

std::string jsonString(const std::wstring &value) {
  return "\"" + escapeJson(utf8(value)) + "\"";
}

std::wstring securityDescriptorSddl(PSECURITY_DESCRIPTOR descriptor, DWORD &error) {
  LPWSTR text = nullptr;
  constexpr SECURITY_INFORMATION fields = OWNER_SECURITY_INFORMATION |
      GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION | SACL_SECURITY_INFORMATION;
  if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(
          descriptor, SDDL_REVISION_1, fields, &text, nullptr)) {
    error = GetLastError();
    return L"";
  }
  std::wstring result(text);
  LocalFree(text);
  error = ERROR_SUCCESS;
  return result;
}

std::string aceTypeName(BYTE type) {
  switch (type) {
    case ACCESS_ALLOWED_ACE_TYPE: return "ACCESS_ALLOWED_ACE";
    case ACCESS_DENIED_ACE_TYPE: return "ACCESS_DENIED_ACE";
    case SYSTEM_AUDIT_ACE_TYPE: return "SYSTEM_AUDIT_ACE";
    case SYSTEM_ALARM_ACE_TYPE: return "SYSTEM_ALARM_ACE";
    case ACCESS_ALLOWED_COMPOUND_ACE_TYPE: return "ACCESS_ALLOWED_COMPOUND_ACE";
    case ACCESS_ALLOWED_OBJECT_ACE_TYPE: return "ACCESS_ALLOWED_OBJECT_ACE";
    case ACCESS_DENIED_OBJECT_ACE_TYPE: return "ACCESS_DENIED_OBJECT_ACE";
    case SYSTEM_AUDIT_OBJECT_ACE_TYPE: return "SYSTEM_AUDIT_OBJECT_ACE";
    case SYSTEM_ALARM_OBJECT_ACE_TYPE: return "SYSTEM_ALARM_OBJECT_ACE";
    case ACCESS_ALLOWED_CALLBACK_ACE_TYPE: return "ACCESS_ALLOWED_CALLBACK_ACE";
    case ACCESS_DENIED_CALLBACK_ACE_TYPE: return "ACCESS_DENIED_CALLBACK_ACE";
    case ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE: return "ACCESS_ALLOWED_CALLBACK_OBJECT_ACE";
    case ACCESS_DENIED_CALLBACK_OBJECT_ACE_TYPE: return "ACCESS_DENIED_CALLBACK_OBJECT_ACE";
    case SYSTEM_AUDIT_CALLBACK_ACE_TYPE: return "SYSTEM_AUDIT_CALLBACK_ACE";
    case SYSTEM_ALARM_CALLBACK_ACE_TYPE: return "SYSTEM_ALARM_CALLBACK_ACE";
    case SYSTEM_AUDIT_CALLBACK_OBJECT_ACE_TYPE: return "SYSTEM_AUDIT_CALLBACK_OBJECT_ACE";
    case SYSTEM_ALARM_CALLBACK_OBJECT_ACE_TYPE: return "SYSTEM_ALARM_CALLBACK_OBJECT_ACE";
    case SYSTEM_MANDATORY_LABEL_ACE_TYPE: return "SYSTEM_MANDATORY_LABEL_ACE";
    case SYSTEM_RESOURCE_ATTRIBUTE_ACE_TYPE: return "SYSTEM_RESOURCE_ATTRIBUTE_ACE";
    case SYSTEM_SCOPED_POLICY_ID_ACE_TYPE: return "SYSTEM_SCOPED_POLICY_ID_ACE";
    case SYSTEM_PROCESS_TRUST_LABEL_ACE_TYPE: return "SYSTEM_PROCESS_TRUST_LABEL_ACE";
    case SYSTEM_ACCESS_FILTER_ACE_TYPE: return "SYSTEM_ACCESS_FILTER_ACE";
    default: return "unknown";
  }
}

bool aceTypeHasMaskAndSid(BYTE type) {
  return type <= SYSTEM_ACCESS_FILTER_ACE_TYPE;
}

bool aceTypeHasObjectFields(BYTE type) {
  return type == ACCESS_ALLOWED_OBJECT_ACE_TYPE ||
         type == ACCESS_DENIED_OBJECT_ACE_TYPE ||
         type == SYSTEM_AUDIT_OBJECT_ACE_TYPE ||
         type == SYSTEM_ALARM_OBJECT_ACE_TYPE ||
         type == ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE ||
         type == ACCESS_DENIED_CALLBACK_OBJECT_ACE_TYPE ||
         type == SYSTEM_AUDIT_CALLBACK_OBJECT_ACE_TYPE ||
         type == SYSTEM_ALARM_CALLBACK_OBJECT_ACE_TYPE;
}

std::string aceFlagNamesJson(BYTE flags) {
  std::string json = "[";
  bool first = true;
  const auto append = [&](BYTE flag, const char *name) {
    if ((flags & flag) == 0) return;
    if (!first) json += ",";
    json += "\"" + std::string(name) + "\"";
    first = false;
  };
  append(OBJECT_INHERIT_ACE, "OBJECT_INHERIT_ACE");
  append(CONTAINER_INHERIT_ACE, "CONTAINER_INHERIT_ACE");
  append(NO_PROPAGATE_INHERIT_ACE, "NO_PROPAGATE_INHERIT_ACE");
  append(INHERIT_ONLY_ACE, "INHERIT_ONLY_ACE");
  append(INHERITED_ACE, "INHERITED_ACE");
  append(SUCCESSFUL_ACCESS_ACE_FLAG, "SUCCESSFUL_ACCESS_ACE_FLAG");
  append(FAILED_ACCESS_ACE_FLAG, "FAILED_ACCESS_ACE_FLAG");
  json += "]";
  return json;
}

std::string aceBytesHex(const BYTE *bytes, size_t length) {
  constexpr char digits[] = "0123456789ABCDEF";
  std::string hex;
  hex.reserve(length * 2);
  for (size_t index = 0; index < length; ++index) {
    hex += digits[bytes[index] >> 4];
    hex += digits[bytes[index] & 0x0F];
  }
  return hex;
}

size_t aceSidOffset(BYTE type, const BYTE *bytes, size_t size) {
  if (!aceTypeHasMaskAndSid(type)) return 0;
  size_t offset = sizeof(ACE_HEADER) + sizeof(ACCESS_MASK);
  if (aceTypeHasObjectFields(type)) {
    if (size < offset + sizeof(DWORD)) return 0;
    DWORD objectFlags = 0;
    std::memcpy(&objectFlags, bytes + offset, sizeof(objectFlags));
    offset += sizeof(DWORD);
    if (objectFlags & ACE_OBJECT_TYPE_PRESENT) offset += sizeof(GUID);
    if (objectFlags & ACE_INHERITED_OBJECT_TYPE_PRESENT) offset += sizeof(GUID);
  } else if (type == ACCESS_ALLOWED_COMPOUND_ACE_TYPE) {
    offset += sizeof(USHORT) * 2;
  }
  return offset <= size ? offset : 0;
}

std::string aceSidString(const BYTE *bytes, size_t size, size_t offset, bool &valid) {
  valid = false;
  if (offset == 0 || size < offset + 8) return "";
  const auto *sidBytes = bytes + offset;
  const size_t sidSize = 8 + static_cast<size_t>(sidBytes[1]) * sizeof(DWORD);
  if (sidSize > size - offset || !IsValidSid(const_cast<BYTE *>(sidBytes))) return "";
  LPWSTR text = nullptr;
  if (!ConvertSidToStringSidW(const_cast<BYTE *>(sidBytes), &text)) return "";
  const std::wstring sid(text);
  LocalFree(text);
  valid = true;
  return escapeJson(utf8(sid));
}

std::string aceObservationJson(void *value, DWORD order) {
  const auto *header = static_cast<const ACE_HEADER *>(value);
  const auto *bytes = reinterpret_cast<const BYTE *>(value);
  const size_t size = header->AceSize;
  const bool hasMask = aceTypeHasMaskAndSid(header->AceType) &&
                       size >= sizeof(ACE_HEADER) + sizeof(ACCESS_MASK);
  ACCESS_MASK accessMask = 0;
  if (hasMask)
    std::memcpy(&accessMask, bytes + sizeof(ACE_HEADER), sizeof(accessMask));
  const size_t sidOffset = aceSidOffset(header->AceType, bytes, size);
  bool sidValid = false;
  const std::string sid = aceSidString(bytes, size, sidOffset, sidValid);
  const bool expectsSid = aceTypeHasMaskAndSid(header->AceType);
  const bool expectsMask = aceTypeHasMaskAndSid(header->AceType);
  char flagsHex[5] = {};
  std::snprintf(flagsHex, sizeof(flagsHex), "0x%02X", static_cast<unsigned int>(header->AceFlags));
  char maskHex[11] = {};
  if (hasMask)
    std::snprintf(maskHex, sizeof(maskHex), "0x%08lX", static_cast<unsigned long>(accessMask));
  return "{\"order\":" + std::to_string(order) +
         ",\"type\":" + std::to_string(static_cast<unsigned int>(header->AceType)) +
         ",\"typeName\":\"" + aceTypeName(header->AceType) +
         "\",\"flags\":" + std::to_string(static_cast<unsigned int>(header->AceFlags)) +
         ",\"flagsHex\":\"" + flagsHex + "\",\"flagNames\":" + aceFlagNamesJson(header->AceFlags) +
         ",\"accessMask\":" + (hasMask ? std::to_string(static_cast<unsigned long>(accessMask)) : "null") +
         ",\"accessMaskHex\":" + (hasMask ? "\"" + std::string(maskHex) + "\"" : "null") +
         ",\"accessMaskError\":" + ((expectsMask && !hasMask) ? "true" : "false") +
         ",\"sid\":" + (sidValid ? "\"" + sid + "\"" : "null") +
         ",\"sidError\":" + ((expectsSid && !sidValid) ? "true" : "false") +
         ",\"size\":" + std::to_string(size) +
         ",\"bytesHex\":\"" + aceBytesHex(bytes, size) + "\"}";
}

std::string aclObservationJson(PACL acl, bool present, bool defaulted) {
  std::string json = "{\"present\":" + std::string(present ? "true" : "false") +
                     ",\"defaulted\":" + (defaulted ? "true" : "false");
  if (!present) {
    json += ",\"revision\":null,\"size\":null,\"bytesInUse\":null,\"bytesFree\":null,\"aceCount\":0,\"aces\":[],\"error\":null}";
    return json;
  }
  if (!acl) {
    json += ",\"revision\":null,\"size\":null,\"bytesInUse\":null,\"bytesFree\":null,\"aceCount\":null,\"aces\":null,\"error\":\"present ACL pointer is null\"}";
    return json;
  }
  ACL_SIZE_INFORMATION size{};
  if (!GetAclInformation(acl, &size, sizeof(size), AclSizeInformation)) {
    json += ",\"revision\":" + std::to_string(static_cast<unsigned int>(acl->AclRevision)) +
            ",\"size\":" + std::to_string(static_cast<unsigned int>(acl->AclSize)) +
            ",\"bytesInUse\":null,\"bytesFree\":null,\"aceCount\":null,\"aces\":null,\"error\":" +
            std::to_string(GetLastError()) + "}";
    return json;
  }
  json += ",\"revision\":" + std::to_string(static_cast<unsigned int>(acl->AclRevision)) +
          ",\"size\":" + std::to_string(static_cast<unsigned int>(acl->AclSize)) +
          ",\"bytesInUse\":" + std::to_string(static_cast<unsigned long>(size.AclBytesInUse)) +
          ",\"bytesFree\":" + std::to_string(static_cast<unsigned long>(size.AclBytesFree)) +
          ",\"aceCount\":" + std::to_string(static_cast<unsigned long>(size.AceCount)) + ",\"aces\":[";
  DWORD observed = 0;
  DWORD error = ERROR_SUCCESS;
  for (; observed < size.AceCount; ++observed) {
    void *ace = nullptr;
    if (!GetAce(acl, observed, &ace)) {
      error = GetLastError();
      break;
    }
    if (observed) json += ",";
    json += aceObservationJson(ace, observed);
  }
  json += "],\"error\":";
  json += error == ERROR_SUCCESS ? "null" : std::to_string(error);
  json += "}";
  return json;
}

std::string descriptorAclJson(PSECURITY_DESCRIPTOR descriptor, bool sacl) {
  PACL acl = nullptr;
  BOOL present = FALSE;
  BOOL defaulted = FALSE;
  const BOOL readable = sacl
      ? GetSecurityDescriptorSacl(descriptor, &present, &acl, &defaulted)
      : GetSecurityDescriptorDacl(descriptor, &present, &acl, &defaulted);
  if (!readable)
    return "{\"present\":null,\"defaulted\":null,\"revision\":null,\"size\":null,\"bytesInUse\":null,\"bytesFree\":null,\"aceCount\":null,\"aces\":null,\"error\":" +
           std::to_string(GetLastError()) + "}";
  return aclObservationJson(acl, present != FALSE, defaulted != FALSE);
}

std::string descriptorObservationJson(DWORD status, PSECURITY_DESCRIPTOR descriptor) {
  std::string json = "{\"status\":" + std::to_string(status);
  if (status != ERROR_SUCCESS || !descriptor) {
    json += ",\"sddl\":null,\"control\":null,\"controlHex\":null,\"dacl\":null,\"sacl\":null}";
    return json;
  }

  SECURITY_DESCRIPTOR_CONTROL control = 0;
  DWORD revision = 0;
  const bool controlReadable = GetSecurityDescriptorControl(descriptor, &control, &revision) != FALSE;
  const DWORD controlError = controlReadable ? ERROR_SUCCESS : GetLastError();
  char controlHex[8] = {};
  if (controlReadable)
    std::snprintf(controlHex, sizeof(controlHex), "0x%04X", static_cast<unsigned int>(control));
  DWORD sddlError = ERROR_SUCCESS;
  const std::wstring sddl = securityDescriptorSddl(descriptor, sddlError);
  json += ",\"sddl\":" + (sddlError == ERROR_SUCCESS ? jsonString(sddl) : "null") +
      ",\"control\":";
  json += controlReadable ? std::to_string(static_cast<unsigned int>(control)) : "null";
  json += ",\"controlHex\":";
  json += controlReadable ? jsonString(std::wstring(controlHex, controlHex + std::strlen(controlHex))) : "null";
  json += ",\"controlError\":";
  json += controlReadable ? "null" : std::to_string(controlError);
  json += ",\"sddlError\":";
  json += sddlError == ERROR_SUCCESS ? "null" : std::to_string(sddlError);
  json += ",\"dacl\":" + descriptorAclJson(descriptor, false) +
          ",\"sacl\":" + descriptorAclJson(descriptor, true);
  json += "}";
  return json;
}

std::string fileIdentityJson(HANDLE file) {
  FILE_ID_INFO identity{};
  if (!fileId(file, identity))
    return "{\"status\":" + std::to_string(GetLastError()) + ",\"value\":null}";
  char id[33] = {};
  for (size_t index = 0; index < sizeof(identity.FileId.Identifier); ++index)
    std::snprintf(id + index * 2, 3, "%02X", identity.FileId.Identifier[index]);
  char volume[24] = {};
  std::snprintf(volume, sizeof(volume), "0x%016llX",
      static_cast<unsigned long long>(identity.VolumeSerialNumber));
  return "{\"status\":0,\"volumeSerial\":\"" + std::string(volume) +
      "\",\"fileId\":\"" + std::string(id) + "\"}";
}

std::string volumeInformationJson(const std::wstring &path) {
  wchar_t root[MAX_PATH] = {};
  if (!GetVolumePathNameW(path.c_str(), root, static_cast<DWORD>(ARRAYSIZE(root))))
    return "{\"status\":" + std::to_string(GetLastError()) +
        ",\"fileSystem\":null,\"volumeSerial\":null}";
  wchar_t fileSystem[MAX_PATH] = {};
  DWORD volumeSerial = 0;
  if (!GetVolumeInformationW(root, nullptr, 0, &volumeSerial, nullptr, nullptr,
                             fileSystem, static_cast<DWORD>(ARRAYSIZE(fileSystem))))
    return "{\"status\":" + std::to_string(GetLastError()) +
        ",\"fileSystem\":null,\"volumeSerial\":null}";
  char serial[16] = {};
  std::snprintf(serial, sizeof(serial), "0x%08lX", volumeSerial);
  return "{\"status\":0,\"fileSystem\":" + jsonString(fileSystem) +
      ",\"volumeSerial\":\"" + std::string(serial) + "\"}";
}

constexpr SECURITY_INFORMATION diagnosticSecurityFields = OWNER_SECURITY_INFORMATION |
    GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION |
    ATTRIBUTE_SECURITY_INFORMATION | SCOPE_SECURITY_INFORMATION |
    PROCESS_TRUST_LABEL_SECURITY_INFORMATION | ACCESS_FILTER_SECURITY_INFORMATION;

std::string getSecurityInfoObservation(HANDLE file, bool includeFullSacl) {
  PSID owner = nullptr;
  PSID group = nullptr;
  PACL dacl = nullptr;
  PACL sacl = nullptr;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  SECURITY_INFORMATION fields = diagnosticSecurityFields;
  if (includeFullSacl) fields |= SACL_SECURITY_INFORMATION;
  const DWORD status = GetSecurityInfo(file, SE_FILE_OBJECT, fields, &owner, &group,
                                       &dacl, &sacl, &descriptor);
  const std::string result = descriptorObservationJson(status, descriptor);
  if (descriptor) LocalFree(descriptor);
  return result;
}

std::string getNamedSecurityInfoObservation(const std::wstring &path, bool includeFullSacl) {
  PSID owner = nullptr;
  PSID group = nullptr;
  PACL dacl = nullptr;
  PACL sacl = nullptr;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  SECURITY_INFORMATION fields = diagnosticSecurityFields;
  if (includeFullSacl) fields |= SACL_SECURITY_INFORMATION;
  const DWORD status = GetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT,
      fields, &owner, &group, &dacl, &sacl, &descriptor);
  const std::string result = descriptorObservationJson(status, descriptor);
  if (descriptor) LocalFree(descriptor);
  return result;
}

std::string getKernelObjectSecurityObservation(HANDLE file) {
  constexpr SECURITY_INFORMATION fields = OWNER_SECURITY_INFORMATION |
      GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION | SACL_SECURITY_INFORMATION;
  DWORD required = 0;
  if (GetKernelObjectSecurity(file, fields, nullptr, 0, &required))
    return descriptorObservationJson(ERROR_INVALID_DATA, nullptr);
  DWORD status = GetLastError();
  if (status != ERROR_INSUFFICIENT_BUFFER || required == 0)
    return descriptorObservationJson(status, nullptr);

  std::vector<BYTE> buffer(required);
  if (!GetKernelObjectSecurity(file, fields,
      reinterpret_cast<PSECURITY_DESCRIPTOR>(buffer.data()), required, &required)) {
    status = GetLastError();
    return descriptorObservationJson(status, nullptr);
  }
  return descriptorObservationJson(ERROR_SUCCESS,
      reinterpret_cast<PSECURITY_DESCRIPTOR>(buffer.data()));
}

std::string handleObservationJson(HANDLE file) {
  return "{\"fileIdentity\":" + fileIdentityJson(file) +
      ",\"getSecurityInfo\":" + getSecurityInfoObservation(file, false) +
      ",\"getSecurityInfoFull\":" + getSecurityInfoObservation(file, true) +
      ",\"kernelObjectSecurity\":" + getKernelObjectSecurityObservation(file) + "}";
}

bool diagnosticDirectory(std::wstring &directory) {
  const DWORD length = GetEnvironmentVariableW(
      L"GPT_REPO_CONFIG_PUBLISHER_TEST_DIAGNOSTIC_DIR", nullptr, 0);
  if (!length || length > 32768) return false;
  std::vector<wchar_t> buffer(length);
  const DWORD copied = GetEnvironmentVariableW(
      L"GPT_REPO_CONFIG_PUBLISHER_TEST_DIAGNOSTIC_DIR", buffer.data(), length);
  if (!copied || copied >= length) return false;
  directory.assign(buffer.data(), copied);
  return true;
}

bool diagnosticEnabled() {
  std::wstring directory;
  return diagnosticDirectory(directory);
}

// Test builds enable this handshake with GPT_REPO_CONFIG_PUBLISHER_TEST_DIAGNOSTIC_DIR.
// Each phase writes a .json snapshot and waits up to 120 seconds for the harness to
// create a matching .ack file. Phase names describe the publisher transition. A missed
// acknowledgement stops before replacement or returns an indeterminate result afterward.
bool diagnosticCheckpoint(const wchar_t *phase, const std::wstring &path,
                          HANDLE currentHandle, HANDLE originalHandle,
                          const wchar_t *stagingDirectory = nullptr,
                          bool stagingDirectoryRemoved = false) {
  std::wstring directory;
  if (!diagnosticDirectory(directory)) return true;
  std::string json = "{\"phase\":" + jsonString(phase) +
      ",\"path\":" + jsonString(path);
  if (currentHandle && currentHandle != INVALID_HANDLE_VALUE)
    json += ",\"currentHandle\":" + handleObservationJson(currentHandle);
  if (originalHandle && originalHandle != INVALID_HANDLE_VALUE)
    json += ",\"originalHandle\":" + handleObservationJson(originalHandle);
  if (stagingDirectory) {
    json += ",\"stagingDirectoryPath\":" + jsonString(stagingDirectory) +
        ",\"stagingDirectoryRemoved\":" +
        (stagingDirectoryRemoved ? "true" : "false");
  }
  json += "}";

  std::wstring phaseName(phase);
  const std::wstring checkpointPath = childPath(directory, phaseName + L".json");
  Handle trace;
  trace.value = CreateFileW(checkpointPath.c_str(), GENERIC_WRITE, FILE_SHARE_READ,
      nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (!trace.valid()) return false;
  DWORD written = 0;
  const bool saved = WriteFile(trace.value, json.data(), static_cast<DWORD>(json.size()),
                               &written, nullptr) != FALSE && written == json.size();
  trace.close();
  if (!saved) return false;

  const std::wstring acknowledgement = childPath(directory, phaseName + L".ack");
  for (DWORD attempt = 0; attempt < 12000; ++attempt) {
    if (GetFileAttributesW(acknowledgement.c_str()) != INVALID_FILE_ATTRIBUTES) return true;
    Sleep(10);
  }
  return false;
}

std::string inspectPathJson(const std::wstring &path) {
  SecurityPrivilege privilege;
  const bool canInspectFullSecurity = privilege.enable();
  Handle file = openTarget(path, canInspectFullSecurity);
  if (!file.valid())
    return "{\"path\":" + jsonString(path) + ",\"openError\":" +
        std::to_string(GetLastError()) + "}";
  return "{\"path\":" + jsonString(path) +
      ",\"volume\":" + volumeInformationJson(path) +
      ",\"fileIdentity\":" + fileIdentityJson(file.value) +
      ",\"getSecurityInfo\":" + getSecurityInfoObservation(file.value, false) +
      ",\"getSecurityInfoFull\":" + getSecurityInfoObservation(file.value, true) +
      ",\"kernelObjectSecurity\":" + getKernelObjectSecurityObservation(file.value) +
      ",\"getNamedSecurityInfo\":" + getNamedSecurityInfoObservation(path, false) +
      ",\"getNamedSecurityInfoFull\":" + getNamedSecurityInfoObservation(path, true) +
      ",\"securityPrivilegeEnabled\":" + (canInspectFullSecurity ? "true" : "false") + "}";
}

int emitDiagnosticInspection(const std::wstring &path) {
  const std::string json = inspectPathJson(path);
  std::fwrite(json.data(), 1, json.size(), stdout);
  std::fputc('\n', stdout);
  return 0;
}
#endif

int emit(const Result &result) {
  switch (result.outcome) {
    case Outcome::ready:
      std::puts("{\"outcome\":\"ready\"}");
      return 0;
    case Outcome::published:
      std::puts("{\"outcome\":\"published\"}");
      return 0;
    case Outcome::cleanupWarning:
      std::printf("{\"outcome\":\"published-cleanup-warning\",\"reason\":\"%s\"}\n",
                  escapeJson(result.reason).c_str());
      return 0;
    case Outcome::notPublished:
      std::printf("{\"outcome\":\"not-published\",\"reason\":\"%s\"}\n",
                  escapeJson(result.reason).c_str());
      return 2;
    case Outcome::indeterminate:
      std::printf("{\"outcome\":\"indeterminate\",\"reason\":\"%s\"}\n",
                  escapeJson(result.reason).c_str());
      return 3;
  }
  return 3;
}

Result publish(const std::wstring &inputPath, bool validateOnly) {
  std::wstring parentPath, name;
  if (!eligiblePath(inputPath, parentPath, name))
    return {Outcome::notPublished, "Expected an absolute local drive path without aliases"};

  Handle parent;
  std::wstring parentCanonical;
  bool parentExists = false;
  if (!prepareParent(parentPath, !validateOnly, parent, parentCanonical, parentExists))
    return {Outcome::notPublished, "Parent directory is unavailable or is not on local NTFS"};
  if (validateOnly && !parentExists) return {Outcome::ready, ""};
  const std::wstring targetPath = childPath(parentCanonical, name);

  SecurityPrivilege privilege;
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
  const bool diagnosticFullSecurity = diagnosticEnabled();
  bool securityPrivilegeEnabled = false;
  if (diagnosticFullSecurity) {
    securityPrivilegeEnabled = privilege.enable();
    if (!securityPrivilegeEnabled)
      return {Outcome::notPublished, "Complete security diagnostics need SeSecurityPrivilege"};
  }
  Handle original = openOriginal(targetPath, diagnosticFullSecurity);
#else
  Handle original = openOriginal(targetPath, false);
#endif
  const bool existed = original.valid();
  if (!existed && GetLastError() != ERROR_FILE_NOT_FOUND)
    return {Outcome::notPublished, "Cannot inspect the existing target"};
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
  bool securityQueryNeedsPrivilege = diagnosticFullSecurity;
#else
  bool securityQueryNeedsPrivilege = false;
#endif
  if (existed) {
    if (!regularNonReparse(original.value))
      return {Outcome::notPublished, "Existing target is not a writable regular file"};
  }
  Security originalSecurity;
  FILE_ID_INFO originalId{};
  bool securityReadable = !existed || originalSecurity.read(original.value, true);
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
  const bool forceSecurityReadRetry = hasTestFault("security-read-retry") ||
      hasTestFault("security-privilege-unavailable");
  if (existed && forceSecurityReadRetry)
    securityReadable = false;
#endif
  if (!securityReadable) {
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
    if (!securityPrivilegeEnabled && !privilege.enable())
#else
    if (!privilege.enable())
#endif
      return {Outcome::notPublished, "Cannot inspect existing access-control policy fields"};
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
    securityPrivilegeEnabled = true;
#endif
    securityQueryNeedsPrivilege = true;
    original.close();
    original = openOriginal(targetPath, true);
    if (!original.valid() || !regularNonReparse(original.value) ||
        !originalSecurity.read(original.value, true))
      return {Outcome::notPublished, "Existing access-control policy fields could not be inspected"};
  }
  if (existed && !fileId(original.value, originalId))
    return {Outcome::notPublished, "Existing target is unsupported or inaccessible"};
  SECURITY_INFORMATION saclFields = 0;
  if (existed && !presentSaclFields(originalSecurity, saclFields))
    return {Outcome::notPublished, "Existing access-control ACEs could not be inspected"};
  const bool preserveSaclInheritance = existed && saclFields &&
      (originalSecurity.control & SE_SACL_PROTECTED);
  // Field-specific reads normally use READ_CONTROL; protected SACLs and selected policy updates need this privilege.
  const bool needsSecurityPrivilege = securityQueryNeedsPrivilege ||
      (existed && (saclFields & (SCOPE_SECURITY_INFORMATION |
          PROCESS_TRUST_LABEL_SECURITY_INFORMATION | ACCESS_FILTER_SECURITY_INFORMATION)) != 0) ||
      preserveSaclInheritance;
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
  if (needsSecurityPrivilege && !securityPrivilegeEnabled) {
    if (!privilege.enable())
      return {Outcome::notPublished, "Existing access-control policy needs an unavailable security privilege"};
    securityPrivilegeEnabled = true;
  }
#else
  if (needsSecurityPrivilege && !privilege.enable())
    return {Outcome::notPublished, "Existing access-control policy needs an unavailable security privilege"};
#endif
  FileDigest originalDigest{};
  if (existed && !validateOnly && !digestFile(original.value, originalDigest))
    return {Outcome::notPublished, "Cannot snapshot the existing configuration contents"};
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
  if (existed && !validateOnly && !diagnosticCheckpoint(
          L"01-original-before-staging", targetPath, original.value, INVALID_HANDLE_VALUE))
    return {Outcome::notPublished, "Could not record the original security diagnostic checkpoint"};
#endif
  if (validateOnly)
    return {Outcome::ready, ""};

  const ACL *inheritedFileDacl = existed &&
      !(originalSecurity.control & SE_DACL_PROTECTED) ? originalSecurity.dacl : nullptr;
  PrivateSecurity privateSecurity;
  if (!privateSecurity.initialize(inheritedFileDacl))
    return {Outcome::notPublished, "Cannot construct private staging security"};
  const std::wstring stageName = uniqueStageName();
  if (stageName.empty())
    return {Outcome::notPublished, "Cannot choose a staging name"};
  const std::wstring stageDirectory = childPath(parentCanonical, stageName);
  if (!CreateDirectoryW(stageDirectory.c_str(), &privateSecurity.directoryAttributes))
    return {Outcome::notPublished, "Cannot create private staging directory"};
  Handle stageDir;
  stageDir.value = CreateFileW(stageDirectory.c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  FILE_ATTRIBUTE_TAG_INFO stageDirInfo{};
  if (!stageDir.valid() || !GetFileInformationByHandleEx(stageDir.value,
      FileAttributeTagInfo, &stageDirInfo, sizeof(stageDirInfo)) ||
      !(stageDirInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) ||
      (stageDirInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) ||
      !privateSecurity.verify(stageDir.value, true)) {
    stageDir.close();
    RemoveDirectoryW(stageDirectory.c_str());
    return {Outcome::notPublished, "Cannot verify private staging directory"};
  }

  const std::wstring stagePath = childPath(stageDirectory, L"config");
  Handle stage;
  // FlushFileBuffers requires GENERIC_WRITE, which FILE_WRITE_DATA alone does not grant.
  stage.value = CreateFileW(stagePath.c_str(), GENERIC_WRITE | FILE_READ_ATTRIBUTES |
      READ_CONTROL | WRITE_DAC | WRITE_OWNER | DELETE |
      (needsSecurityPrivilege ? ACCESS_SYSTEM_SECURITY : 0),
      FILE_SHARE_READ | FILE_SHARE_DELETE,
      &privateSecurity.newFileAttributes,
      CREATE_NEW, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (!stage.valid() || !regularNonReparse(stage.value) ||
      !privateSecurity.verify(stage.value, false, true)) {
    cleanupStage(stage, stageDir, stagePath, stageDirectory, privateSecurity);
    return {Outcome::notPublished, "Cannot create and verify private staging file"};
  }
  FILE_ID_INFO stageId{};
  bool prepared = fileId(stage.value, stageId);
  char stagingFailureDetails[160] = {};
  const char *stagingFailure = "Cannot inspect staged file identity";
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
  if (prepared && !diagnosticCheckpoint(L"02-stage-after-create", stagePath,
                                        stage.value, original.value)) {
    prepared = false;
    stagingFailure = "Could not record the staging creation diagnostic checkpoint";
  }
#endif
  BYTE buffer[65536];
  HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
  while (prepared) {
    DWORD received = 0;
    if (!ReadFile(input, buffer, sizeof(buffer), &received, nullptr)) {
      // Closing the parent's anonymous-pipe writer signals EOF as ERROR_BROKEN_PIPE.
      if (GetLastError() == ERROR_BROKEN_PIPE) break;
      prepared = false;
      stagingFailure = "Cannot read configuration input for staging";
      break;
    }
    if (received == 0) break;
    DWORD written = 0;
    if (!WriteFile(stage.value, buffer, received, &written, nullptr) || written != received) {
      prepared = false;
      stagingFailure = "Cannot write configuration contents to staging file";
      break;
    }
  }
  if (prepared && !FlushFileBuffers(stage.value)) {
    prepared = false;
    stagingFailure = "Cannot flush staged configuration contents";
  }
  if (prepared && existed && !applyExistingSecurity(stage.value, originalSecurity,
                                                     saclFields, preserveSaclInheritance)) {
    prepared = false;
    stagingFailure = "Cannot preserve existing access-control metadata on staging file";
  }
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
  if (prepared && existed && !diagnosticCheckpoint(L"03-stage-after-security", stagePath,
                                                    stage.value, original.value)) {
    prepared = false;
    stagingFailure = "Could not record the staged security diagnostic checkpoint";
  }
#endif
  Security stageSecurity;
  if (prepared && !stageSecurity.read(stage.value, existed)) {
    prepared = false;
    stagingFailure = "Cannot inspect staged access-control fields";
  }
  if (prepared && existed) {
    const char *mismatch = securityMismatch(originalSecurity, stageSecurity, true);
    if (mismatch) {
      prepared = false;
      stagingFailure = mismatch;
      if (daclControlFlagsMismatch(originalSecurity, stageSecurity, true)) {
        std::snprintf(stagingFailureDetails, sizeof(stagingFailureDetails),
            "Security DACL control flags differ from the original (original=0x%04X staged=0x%04X)",
            static_cast<unsigned int>(originalSecurity.control),
            static_cast<unsigned int>(stageSecurity.control));
        stagingFailure = stagingFailureDetails;
      }
    }
  }
  if (prepared && !existed && !privateSecurity.verify(stage.value, false, true)) {
    prepared = false;
    stagingFailure = "Private staging file access controls changed before publication";
  }

  // Recheck that staging is still protected immediately before publication.
  if (prepared && !privateSecurity.verify(stageDir.value, true)) {
    prepared = false;
    stagingFailure = "Private staging directory access controls changed before publication";
  }
  if (!prepared) {
    const StageCleanup cleanup = cleanupStage(stage, stageDir, stagePath,
                                               stageDirectory, privateSecurity);
    if (cleanup.removed)
      return {Outcome::notPublished, stagingFailure};
    return {Outcome::notPublished, cleanup.ownerOnly
        ? "Staging verification failed; cleanup was incomplete and retained data remains owner-only"
        : "Staging verification failed; cleanup was incomplete and retained data protection could not be verified"};
  }

#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
  char fault[64] = {};
  const DWORD faultLength = GetEnvironmentVariableA("GPT_REPO_CONFIG_PUBLISHER_TEST_FAULT",
      fault, sizeof(fault));
  if (faultLength >= sizeof(fault)) fault[0] = '\0';
  if (std::strcmp(fault, "json-escape-before-publish") == 0) {
    cleanupStage(stage, stageDir, stagePath, stageDirectory, privateSecurity);
    return {Outcome::notPublished, "Injected \"quoted\" path \\ failure\nmessage"};
  }
  if (std::strcmp(fault, "leave-private-stage-before-publish") == 0) {
    if (!privateSecurity.protectStage(stage.value))
      return {Outcome::notPublished, "Injected prepublication failure; retained staging data protection could not be verified"};
    stage.close();
    stageDir.close();
    return {Outcome::notPublished, "Injected prepublication failure; retained staging data is owner-only"};
  }
  if (std::strcmp(fault, "fail-before-publish") == 0) {
    cleanupStage(stage, stageDir, stagePath, stageDirectory, privateSecurity);
    return {Outcome::notPublished, "Injected prepublication failure"};
  }
  if (std::strcmp(fault, "stall-before-publish") == 0) Sleep(5000);
  if (std::strcmp(fault, "terminate-before-publish") == 0) ExitProcess(86);
#endif

#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
  if (diagnosticEnabled() && !diagnosticCheckpoint(L"04-before-replacement", stagePath,
                                                    stage.value, original.value)) {
    cleanupStage(stage, stageDir, stagePath, stageDirectory, privateSecurity);
    return {Outcome::notPublished, "Could not record the prepublication security diagnostic checkpoint"};
  }
#endif

  // Replace the target with one handle-based rename; this provides no compare-and-swap
  // or power-loss durability guarantee.
  const size_t bytes = offsetof(FILE_RENAME_INFO, FileName) +
      (targetPath.size() + 1) * sizeof(wchar_t);
  std::vector<BYTE> renameBytes(bytes);
  auto *rename = reinterpret_cast<FILE_RENAME_INFO *>(renameBytes.data());
  rename->Flags = 0x00000001 | 0x00000002; // Replace even when readers have the old target open.
  rename->RootDirectory = nullptr;
  rename->FileNameLength = static_cast<DWORD>(targetPath.size() * sizeof(wchar_t));
  std::memcpy(rename->FileName, targetPath.c_str(),
              (targetPath.size() + 1) * sizeof(wchar_t));
  const bool publicationReportedSuccess = SetFileInformationByHandle(stage.value,
      FileRenameInfoEx, rename, static_cast<DWORD>(renameBytes.size())) != FALSE;
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
  if (diagnosticEnabled() && !diagnosticCheckpoint(L"05-after-replacement", targetPath,
                                                    stage.value, original.value))
    return {Outcome::indeterminate, "Could not record the postpublication security diagnostic checkpoint"};
  if (std::strcmp(fault, "terminate-after-publish") == 0) ExitProcess(86);
#endif

  Handle final = openTarget(targetPath, needsSecurityPrivilege);
  const bool finalMissing = !final.valid() && GetLastError() == ERROR_FILE_NOT_FOUND;
  FILE_ID_INFO finalId{};
  const bool finalIsStage = final.valid() && regularNonReparse(final.value) &&
      fileId(final.value, finalId) &&
      sameId(finalId, stageId);
  std::string finalSecurityFailure;
  if (finalIsStage) {
    Security finalSecurity;
    if (existed) {
      if (!finalSecurity.read(final.value, true)) {
        finalSecurityFailure = "Published target security could not be inspected";
#if !defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
        return {Outcome::indeterminate, finalSecurityFailure};
#else
        if (!diagnosticEnabled()) return {Outcome::indeterminate, finalSecurityFailure};
#endif
      } else if (const char *mismatch = securityMismatch(originalSecurity, finalSecurity, true)) {
        if (std::strcmp(mismatch, "Security DACL control flags differ from the original") == 0 &&
            daclControlFlagsMismatch(originalSecurity, finalSecurity, true)) {
          char details[160] = {};
          std::snprintf(details, sizeof(details),
              "Security DACL control flags differ from the original (original=0x%04X published=0x%04X)",
              static_cast<unsigned int>(originalSecurity.control),
              static_cast<unsigned int>(finalSecurity.control));
          finalSecurityFailure = details;
        } else {
          finalSecurityFailure = mismatch;
        }
#if !defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
        return {Outcome::indeterminate, finalSecurityFailure};
#else
        if (!diagnosticEnabled()) return {Outcome::indeterminate, finalSecurityFailure};
#endif
      }
    } else if (!privateSecurity.verify(final.value, false, true)) {
      finalSecurityFailure = "Published target security could not be verified";
#if !defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
      return {Outcome::indeterminate, finalSecurityFailure};
#else
      if (!diagnosticEnabled()) return {Outcome::indeterminate, finalSecurityFailure};
#endif
    }
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
    if (diagnosticEnabled()) {
      original.close();
      if (!diagnosticCheckpoint(L"06-after-original-handle-close", targetPath,
                                stage.value, INVALID_HANDLE_VALUE))
        return {Outcome::indeterminate, "Could not record the original-handle-close diagnostic checkpoint"};
    }
#endif
    final.close();
    stage.close();
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
    if (diagnosticEnabled() && !diagnosticCheckpoint(
            L"07-after-replacement-handles-close", targetPath,
            INVALID_HANDLE_VALUE, INVALID_HANDLE_VALUE))
      return {Outcome::indeterminate, "Could not record the replacement-handle-close diagnostic checkpoint"};
#endif
    stageDir.close();
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
    if (std::strcmp(fault, "output-overflow-after-publish") == 0) {
      char overflow[16 * 1024];
      std::memset(overflow, 'x', sizeof(overflow));
      for (int index = 0; index < 64; ++index) {
        if (std::fwrite(overflow, 1, sizeof(overflow), stdout) != sizeof(overflow)) break;
      }
      std::fflush(stdout);
    }
    if (std::strcmp(fault, "cleanup-warning") == 0)
      return {Outcome::cleanupWarning, "Injected staging cleanup failure after publication"};
#endif
    const bool stageDirectoryRemoved = RemoveDirectoryW(stageDirectory.c_str()) != FALSE;
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
    if (diagnosticEnabled() && !diagnosticCheckpoint(
            L"08-after-stage-directory-removal", targetPath,
        INVALID_HANDLE_VALUE, INVALID_HANDLE_VALUE,
        stageDirectory.c_str(), stageDirectoryRemoved))
      return {Outcome::indeterminate, "Could not record the staging-directory-removal diagnostic checkpoint"};
#endif
    if (!finalSecurityFailure.empty())
      return {Outcome::indeterminate, finalSecurityFailure};
    if (!stageDirectoryRemoved)
      return {Outcome::cleanupWarning, "Published, but private staging directory cleanup failed"};
    return {Outcome::published, ""};
  }
  if (!publicationReportedSuccess) {
    Handle remaining = openTarget(stagePath, needsSecurityPrivilege);
    FILE_ID_INFO remainingId{};
    const bool stageStillThere = remaining.valid() && fileId(remaining.value, remainingId) &&
        sameId(remainingId, stageId);
    Security failedTargetSecurity;
    FileDigest failedTargetDigest{};
    const bool originalStillThere = existed
        ? (final.valid() && regularNonReparse(final.value) &&
           fileId(final.value, finalId) && sameId(finalId, originalId) &&
           failedTargetSecurity.read(final.value, true) &&
           sameSecurity(originalSecurity, failedTargetSecurity) &&
           digestFile(final.value, failedTargetDigest) &&
           std::memcmp(originalDigest.data(), failedTargetDigest.data(), originalDigest.size()) == 0)
        : finalMissing;
    if (stageStillThere && originalStillThere) {
      remaining.close();
      final.close();
      const StageCleanup cleanup = cleanupStage(stage, stageDir, stagePath,
                                                 stageDirectory, privateSecurity);
      if (cleanup.removed)
        return {Outcome::notPublished, "The native replacement did not publish the staging file"};
      return {Outcome::notPublished, cleanup.ownerOnly
          ? "The native replacement did not publish; cleanup was incomplete and retained data remains owner-only"
          : "The native replacement did not publish; cleanup was incomplete and retained data protection could not be verified"};
    }
  }
  return {Outcome::indeterminate,
      "Cannot prove the final target after the native replacement attempt; private staging was retained"};
}

} // namespace

int wmain(int argc, wchar_t **argv) {
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
  if (argc == 3 && std::wcscmp(argv[1], L"--diagnostic-inspect") == 0)
    return emitDiagnosticInspection(argv[2]);
#endif
  if (argc != 3 || (std::wcscmp(argv[1], L"--validate") != 0 &&
                    std::wcscmp(argv[1], L"--publish") != 0))
    return emit({Outcome::notPublished, "Expected --validate or --publish and one absolute path"});
  return emit(publish(argv[2], std::wcscmp(argv[1], L"--validate") == 0));
}
