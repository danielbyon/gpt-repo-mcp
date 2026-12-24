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
#include <io.h>
#include <fcntl.h>
#include "../configuration-publisher/session.h"
#include <aclapi.h>
#include <bcrypt.h>
#include <rpc.h>

#include <array>
#include <cstddef>
#include <cstdint>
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

constexpr SECURITY_INFORMATION ownerGroupDaclFields = OWNER_SECURITY_INFORMATION |
    GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
constexpr SECURITY_INFORMATION accessSaclFields = LABEL_SECURITY_INFORMATION |
    ATTRIBUTE_SECURITY_INFORMATION | SCOPE_SECURITY_INFORMATION |
    PROCESS_TRUST_LABEL_SECURITY_INFORMATION | ACCESS_FILTER_SECURITY_INFORMATION;

struct Security {
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  PSECURITY_DESCRIPTOR saclDescriptor = nullptr;
  PSID owner = nullptr;
  PSID group = nullptr;
  PACL dacl = nullptr;
  PACL sacl = nullptr;
  SECURITY_DESCRIPTOR_CONTROL control = 0;
  ~Security() {
    if (saclDescriptor) LocalFree(saclDescriptor);
    if (descriptor) LocalFree(descriptor);
  }
  Security(const Security &) = delete;
  Security &operator=(const Security &) = delete;
  Security() = default;

  bool read(HANDLE file, bool includeAccessSacl = false) {
    if (descriptor) LocalFree(descriptor);
    if (saclDescriptor) LocalFree(saclDescriptor);
    descriptor = nullptr;
    saclDescriptor = nullptr;
    owner = group = nullptr;
    dacl = sacl = nullptr;
    control = 0;
    if (GetSecurityInfo(file, SE_FILE_OBJECT, ownerGroupDaclFields, &owner, &group, &dacl, nullptr,
                        &descriptor) != ERROR_SUCCESS) return false;
    DWORD revision = 0;
    if (!descriptor || !GetSecurityDescriptorControl(descriptor, &control, &revision)) return false;
    if (!includeAccessSacl) return true;

    if (GetSecurityInfo(file, SE_FILE_OBJECT, accessSaclFields, nullptr, nullptr, nullptr, &sacl,
                        &saclDescriptor) != ERROR_SUCCESS || !saclDescriptor) return false;
    SECURITY_DESCRIPTOR_CONTROL saclControl = 0;
    if (!GetSecurityDescriptorControl(saclDescriptor, &saclControl, &revision)) return false;
    constexpr SECURITY_DESCRIPTOR_CONTROL saclControlMask = static_cast<SECURITY_DESCRIPTOR_CONTROL>(
        SE_SACL_PROTECTED | SE_SACL_AUTO_INHERITED | SE_SACL_AUTO_INHERIT_REQ);
    control = static_cast<SECURITY_DESCRIPTOR_CONTROL>(
        (control & ~saclControlMask) | (saclControl & saclControlMask));
    return true;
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
    return left == right ? nullptr : "DACL presence differs from the original";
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
      if (!getAce(right, index, &ace)) return "Compared DACL entries could not be inspected";
      if (reinterpret_cast<ACE_HEADER *>(ace)->AceFlags & INHERITED_ACE) ++stagedInherited;
    }
    if (right->AceCount > left->AceCount)
      return stagedInherited > originalInherited
          ? "DACL has additional inherited ACEs"
          : "DACL has additional explicit ACEs";
    return originalInherited > stagedInherited
        ? "DACL is missing inherited ACEs"
        : "DACL is missing explicit ACEs";
  }
  for (DWORD index = 0; index < left->AceCount; ++index) {
    void *leftAce = nullptr;
    void *rightAce = nullptr;
    if (!getAce(left, index, &leftAce) || !getAce(right, index, &rightAce))
      return "Compared DACL entries could not be inspected";
    const auto *leftHeader = reinterpret_cast<ACE_HEADER *>(leftAce);
    const auto *rightHeader = reinterpret_cast<ACE_HEADER *>(rightAce);
    if (leftHeader->AceType != rightHeader->AceType)
      return "DACL entry type differs from the original";
    if (leftHeader->AceFlags != rightHeader->AceFlags)
      return "DACL inheritance flags differ from the original";
    if (leftHeader->AceSize != rightHeader->AceSize)
      return "DACL entry size differs from the original";
    if (std::memcmp(leftAce, rightAce, leftHeader->AceSize) != 0)
      return "DACL access entry differs from the original";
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

enum class SecurityMismatchCategory { other, daclControlFlags };

struct SecurityMismatch {
  SecurityMismatch(const char *message = nullptr,
                   SecurityMismatchCategory category = SecurityMismatchCategory::other)
      : message(message), category(category) {}

  const char *message;
  SecurityMismatchCategory category;
};

SecurityMismatch securityMismatch(const Security &left, const Security &right,
                                  bool allowAutoInheritedStatus = false) {
  if (!left.owner || !right.owner) return {"Security owner could not be inspected"};
  if (!EqualSid(left.owner, right.owner)) return {"Security owner differs from the original"};
  if (!left.group || !right.group) return {"Security group could not be inspected"};
  if (!EqualSid(left.group, right.group)) return {"Security group differs from the original"};
  if (const char *daclDifference = aclMismatch(left.dacl, right.dacl))
    return {daclDifference};
  if (!sameAccessSacl(left.sacl, right.sacl))
    return {"Security access-control SACL fields differ from the original"};
  constexpr SECURITY_DESCRIPTOR_CONTROL saclMask = static_cast<SECURITY_DESCRIPTOR_CONTROL>(
      SE_SACL_PROTECTED | SE_SACL_AUTO_INHERITED | SE_SACL_AUTO_INHERIT_REQ);
  if (daclControlFlagsMismatch(left, right, allowAutoInheritedStatus))
    return {"Security DACL control flags differ from the original",
            SecurityMismatchCategory::daclControlFlags};
  if ((hasAccessSacl(left.sacl) || hasAccessSacl(right.sacl)) &&
      (left.control & saclMask) != (right.control & saclMask))
    return {"Security SACL control flags differ from the original"};
  return {};
}

bool sameSecurity(const Security &left, const Security &right) {
  return securityMismatch(left, right).message == nullptr;
}

bool sameDaclState(const Security &left, const Security &right) {
  return aclMismatch(left.dacl, right.dacl) == nullptr &&
      !daclControlFlagsMismatch(left, right);
}

bool sameAccessSaclState(const Security &left, const Security &right) {
  if (!sameAccessSacl(left.sacl, right.sacl)) return false;
  if (!(hasAccessSacl(left.sacl) || hasAccessSacl(right.sacl))) return true;
  constexpr SECURITY_DESCRIPTOR_CONTROL saclMask = static_cast<SECURITY_DESCRIPTOR_CONTROL>(
      SE_SACL_PROTECTED | SE_SACL_AUTO_INHERITED | SE_SACL_AUTO_INHERIT_REQ);
  return (left.control & saclMask) == (right.control & saclMask);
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
    if (!CreateDirectoryW(next.c_str(), nullptr) && GetLastError() != ERROR_ALREADY_EXISTS) return false;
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
  const SECURITY_INFORMATION ownerGroupFields = OWNER_SECURITY_INFORMATION |
      GROUP_SECURITY_INFORMATION;
  const DWORD ownerGroupStatus = SetSecurityInfo(stage, SE_FILE_OBJECT, ownerGroupFields,
      original.owner, original.group, nullptr, nullptr);
  if (ownerGroupStatus != ERROR_SUCCESS) return false;

  Security staged;
  if (!staged.read(stage, true)) return false;
  const bool setDacl = !sameDaclState(original, staged);
  const bool setSacl = !sameAccessSaclState(original, staged);
  const bool protectedDacl = (original.control & SE_DACL_PROTECTED) != 0;
  if (setDacl) {
    std::vector<BYTE> explicitDaclStorage;
    PACL dacl = original.dacl;
    // Unprotected DACLs inherit from the staging parent; protected DACLs retain stored ACEs.
    if (!protectedDacl && !copyExplicitDacl(original.dacl, explicitDaclStorage, dacl))
      return false;
    SECURITY_INFORMATION fields = DACL_SECURITY_INFORMATION |
        (protectedDacl ? PROTECTED_DACL_SECURITY_INFORMATION
                       : UNPROTECTED_DACL_SECURITY_INFORMATION);
    if (SetSecurityInfo(stage, SE_FILE_OBJECT, fields, nullptr, nullptr, dacl, nullptr) !=
        ERROR_SUCCESS) return false;
  }
  if (setSacl) {
    if (!saclFields) return false;
    SECURITY_INFORMATION fields = saclFields;
    if (preserveSaclInheritance) {
      fields |= (original.control & SE_SACL_PROTECTED) ? PROTECTED_SACL_SECURITY_INFORMATION
                                                       : UNPROTECTED_SACL_SECURITY_INFORMATION;
    }
    if (SetSecurityInfo(stage, SE_FILE_OBJECT, fields, nullptr, nullptr, nullptr,
                        original.sacl) != ERROR_SUCCESS) return false;
  }
  return true;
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

Result publish(const std::wstring &inputPath, bool validateOnly, const std::string *frame = nullptr) {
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

  Handle original = openOriginal(targetPath, false);
  const bool existed = original.valid();
  if (!existed && GetLastError() != ERROR_FILE_NOT_FOUND)
    return {Outcome::notPublished, "Cannot inspect the existing target"};
  SecurityPrivilege privilege;
  bool securityQueryNeedsPrivilege = false;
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
    if (!privilege.enable())
      return {Outcome::notPublished, "Cannot inspect existing access-control policy fields"};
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
  if (needsSecurityPrivilege && !privilege.enable())
    return {Outcome::notPublished, "Existing access-control policy needs an unavailable security privilege"};
  FileDigest originalDigest{};
  if (existed && !validateOnly && !digestFile(original.value, originalDigest))
    return {Outcome::notPublished, "Cannot snapshot the existing configuration contents"};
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
  BYTE buffer[65536];
  HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
  if (prepared && frame) {
    DWORD written = 0;
    const DWORD count = static_cast<DWORD>(frame->size());
    prepared = WriteFile(stage.value, frame->data(), count, &written, nullptr) && written == count;
    if (!prepared) stagingFailure = "Cannot stage the complete configuration";
  }
  while (prepared && !frame) {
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
  Security stageSecurity;
  if (prepared && !stageSecurity.read(stage.value, existed)) {
    prepared = false;
    stagingFailure = "Cannot inspect staged access-control fields";
  }
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
  if (prepared && existed) {
    if (hasTestFault("security-stage-dacl-control-mismatch"))
      stageSecurity.control ^= SE_DACL_AUTO_INHERITED;
    if (hasTestFault("security-stage-dacl-category-mismatch")) {
      stageSecurity.dacl = nullptr;
      stageSecurity.control ^= SE_DACL_AUTO_INHERITED;
    }
  }
#endif
  if (prepared && existed) {
    const SecurityMismatch mismatch = securityMismatch(originalSecurity, stageSecurity, true);
    if (mismatch.message) {
      prepared = false;
      stagingFailure = mismatch.message;
      if (mismatch.category == SecurityMismatchCategory::daclControlFlags) {
        std::snprintf(stagingFailureDetails, sizeof(stagingFailureDetails),
            "%s (original=0x%04X staged=0x%04X)", mismatch.message,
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
  if (std::strcmp(fault, "terminate-after-publish") == 0) ExitProcess(86);
#endif

  Handle final = openTarget(targetPath, needsSecurityPrivilege);
  const bool finalMissing = !final.valid() && GetLastError() == ERROR_FILE_NOT_FOUND;
  FILE_ID_INFO finalId{};
  const bool finalIsStage = final.valid() && regularNonReparse(final.value) &&
      fileId(final.value, finalId) &&
      sameId(finalId, stageId);
  if (finalIsStage) {
    std::string verificationFailure;
    Security finalSecurity;
    if (existed) {
      if (!finalSecurity.read(final.value, true))
        verificationFailure = "Published target security could not be inspected";
      if (verificationFailure.empty()) {
        const SecurityMismatch mismatch = securityMismatch(originalSecurity, finalSecurity, true);
        if (mismatch.message) {
          if (mismatch.category == SecurityMismatchCategory::daclControlFlags) {
            char details[160] = {};
            std::snprintf(details, sizeof(details),
                "%s (original=0x%04X published=0x%04X)", mismatch.message,
                static_cast<unsigned int>(originalSecurity.control),
                static_cast<unsigned int>(finalSecurity.control));
            verificationFailure = details;
          } else {
            verificationFailure = mismatch.message;
          }
        }
      }
    } else if (!privateSecurity.verify(final.value, false, true)) {
      verificationFailure = "Published target security could not be verified";
    }
    original.close();
    final.close();
    stage.close();
    stageDir.close();
    bool stageDirectoryRemoved = false;
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
    if (std::strcmp(fault, "cleanup-warning") == 0) {
      stageDirectoryRemoved = false;
    } else
#endif
    {
      stageDirectoryRemoved = RemoveDirectoryW(stageDirectory.c_str()) != FALSE;
    }
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
    if (std::strcmp(fault, "output-overflow-after-publish") == 0) {
      char overflow[16 * 1024];
      std::memset(overflow, 'x', sizeof(overflow));
      for (int index = 0; index < 64; ++index) {
        if (std::fwrite(overflow, 1, sizeof(overflow), stdout) != sizeof(overflow)) break;
      }
      std::fflush(stdout);
    }
#endif
    if (!verificationFailure.empty()) {
      if (!stageDirectoryRemoved)
        verificationFailure += "; private staging directory cleanup also failed";
      return {Outcome::indeterminate, verificationFailure};
    }
#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
    if (std::strcmp(fault, "cleanup-warning") == 0)
      return {Outcome::cleanupWarning, "Injected staging cleanup failure after publication"};
#endif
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
  const bool offline = argc == 3 && std::wcscmp(argv[1], L"--offline") == 0;
  if (offline || (argc == 3 && std::wcscmp(argv[1], L"--own") == 0)) {
    std::wstring directory, name, canonical;
    Handle parent;
    bool exists = false;
    if (!eligiblePath(argv[2], directory, name) ||
        !prepareParent(directory, true, parent, canonical, exists) ||
        _setmode(_fileno(stdin), _O_BINARY) == -1)
      return emit({Outcome::notPublished, "Cannot establish local registry ownership"});
    const auto target = childPath(canonical, name);
    Handle lock;
    lock.value = CreateFileW((target + L".gpt-repo.lock").c_str(), GENERIC_READ | GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_ALWAYS, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    BY_HANDLE_FILE_INFORMATION info{};
    if (!lock.valid() || !regularNonReparse(lock.value) ||
        !GetFileInformationByHandle(lock.value, &info) || info.nNumberOfLinks != 1 ||
        info.nFileSizeLow != 0 || info.nFileSizeHigh != 0)
      return emit({Outcome::notPublished, "Cannot open the registry ownership file"});
    OVERLAPPED offset{};
    // A server reserves byte zero exclusively. Offline editors share that
    // reservation and queue on byte one before reading the registry.
    const DWORD flags = LOCKFILE_FAIL_IMMEDIATELY | (offline ? 0u : LOCKFILE_EXCLUSIVE_LOCK);
    if (!LockFileEx(lock.value, flags, 0, 1, 0, &offset)) {
      if (GetLastError() != ERROR_LOCK_VIOLATION)
        return emit({Outcome::notPublished, "Cannot lock the registry"});
      std::puts("{\"outcome\":\"busy\"}");
      return 2;
    }
    offset.Offset = 1;
    if (offline && !LockFileEx(lock.value, LOCKFILE_EXCLUSIVE_LOCK, 0, 1, 0, &offset))
      return emit({Outcome::notPublished, "Cannot acquire exclusive offline ownership"});
    return servePublisher([&](const std::string &bytes) {
      Handle current;
      std::wstring resolved;
      bool present = false;
      if (!prepareParent(directory, false, current, resolved, present) || !present || resolved != canonical) {
        emit({Outcome::notPublished, "The registry ownership path changed"});
        return;
      }
      emit(publish(argv[2], false, &bytes));
    });
  }
  if (argc != 3 || (std::wcscmp(argv[1], L"--validate") != 0 &&
                    std::wcscmp(argv[1], L"--publish") != 0))
    return emit({Outcome::notPublished, "Expected --validate or --publish and one absolute path"});
  return emit(publish(argv[2], std::wcscmp(argv[1], L"--validate") == 0));
}
