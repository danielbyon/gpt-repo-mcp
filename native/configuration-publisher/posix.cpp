#include "session.h"
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/acl.h>
#include <fcntl.h>
#include <unistd.h>

#if defined(__APPLE__)
#include <sys/mount.h>
#include <TargetConditionals.h>
#elif defined(__linux__)
#include <sys/vfs.h>
#include <acl/libacl.h>
#endif

#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <limits.h>
#include <string>
#include <vector>

namespace {

struct FileDescriptor {
  int value = -1;
  explicit FileDescriptor(int descriptor = -1) : value(descriptor) {}
  ~FileDescriptor() { if (value >= 0) close(value); }
  FileDescriptor(const FileDescriptor &) = delete;
  FileDescriptor &operator=(const FileDescriptor &) = delete;
  FileDescriptor(FileDescriptor &&other) noexcept : value(other.value) { other.value = -1; }
  FileDescriptor &operator=(FileDescriptor &&other) noexcept {
    if (this != &other) {
      if (value >= 0) close(value);
      value = other.value;
      other.value = -1;
    }
    return *this;
  }
};

struct AclHandle {
  acl_t value = nullptr;
  explicit AclHandle(acl_t acl = nullptr) : value(acl) {}
  ~AclHandle() { if (value != nullptr) acl_free(value); }
  AclHandle(const AclHandle &) = delete;
  AclHandle &operator=(const AclHandle &) = delete;
  AclHandle(AclHandle &&other) noexcept : value(other.value) { other.value = nullptr; }
};

enum class Outcome { kReady, kPublished, kPublishedCleanupWarning, kNotPublished, kIndeterminate };

struct Completed { int code; };

[[noreturn]] void writeJson(Outcome outcome, const char *reason = nullptr) {
  const char *name = "indeterminate";
  int code = 3;
  switch (outcome) {
    case Outcome::kReady: name = "ready"; code = 0; break;
    case Outcome::kPublished: name = "published"; code = 0; break;
    case Outcome::kPublishedCleanupWarning: name = "published-cleanup-warning"; code = 0; break;
    case Outcome::kNotPublished: name = "not-published"; code = 2; break;
    case Outcome::kIndeterminate: name = "indeterminate"; code = 3; break;
  }
  std::printf("{\"outcome\":\"%s\"", name);
  if (reason != nullptr) {
    std::fputs(",\"reason\":\"", stdout);
    for (const unsigned char *cursor = reinterpret_cast<const unsigned char *>(reason); *cursor; ++cursor) {
      if (*cursor == '"' || *cursor == '\\') std::putchar('\\');
      if (*cursor >= 0x20) std::putchar(*cursor);
    }
    std::fputc('"', stdout);
  }
  std::puts("}");
  std::fflush(stdout);
  throw Completed{code};
}

bool isRegularFileOrMissing(const std::string &path, struct stat *information, bool &exists) {
  struct stat current{};
  if (lstat(path.c_str(), &current) == 0) {
    exists = true;
    if (!S_ISREG(current.st_mode)) {
      errno = S_ISLNK(current.st_mode) ? ELOOP : EINVAL;
      return false;
    }
    if (information != nullptr) *information = current;
    return true;
  }
  if (errno == ENOENT) {
    exists = false;
    return true;
  }
  return false;
}

bool isLocalFilesystem(const std::string &directory) {
#if defined(__linux__)
  struct statfs information{};
  if (statfs(directory.c_str(), &information) != 0) return false;
  const long type = information.f_type;
  // These filesystem types can redirect or distribute rename semantics remotely.
  return type != 0x6969 /* NFS */ && type != 0xff534d42 /* CIFS */
      && type != 0x517b /* SMB */ && type != 0x564c /* NCP */
      && type != 0x9fa0 /* PROC */ && type != 0x62656572 /* BEFS */;
#elif defined(__APPLE__)
  struct statfs information{};
  if (statfs(directory.c_str(), &information) != 0) return false;
  const std::string type(information.f_fstypename);
  return type != "nfs" && type != "smbfs" && type != "webdav";
#else
  (void)directory;
  return false;
#endif
}

bool accessAclText(int descriptor, bool &present, std::string &result) {
  errno = 0;
#if defined(__APPLE__)
  acl_t acl = acl_get_fd_np(descriptor, ACL_TYPE_EXTENDED);
  if (acl == nullptr) {
    if (errno == ENOENT) { present = false; result.clear(); return true; }
    return false;
  }
#else
  acl_t acl = acl_get_fd(descriptor);
  if (acl == nullptr) return false;
#endif
  AclHandle held(acl);
  ssize_t length = 0;
  char *text = acl_to_text(acl, &length);
  if (text == nullptr) return false;
  result.assign(text, static_cast<size_t>(length));
  acl_free(text);
  present = true;
  return true;
}

bool setAccessAcl(int descriptor, acl_t acl) {
#if defined(__APPLE__)
  return acl_set_fd_np(descriptor, acl, ACL_TYPE_EXTENDED) == 0;
#else
  return acl_set_fd(descriptor, acl) == 0;
#endif
}

bool clearAccessAcl(int descriptor) {
#if defined(__APPLE__)
  errno = 0;
  AclHandle empty(acl_init(0));
  return empty.value != nullptr && acl_set_fd_np(descriptor, empty.value, ACL_TYPE_EXTENDED) == 0;
#else
  acl_t ownerOnly = acl_from_text("u::rw-,g::---,o::---");
  if (ownerOnly == nullptr) return false;
  AclHandle held(ownerOnly);
  return acl_set_fd(descriptor, ownerOnly) == 0;
#endif
}

bool verifyOwnerOnly(int descriptor, const struct stat &information) {
  if ((information.st_mode & 0077) != 0 || information.st_uid != geteuid()) return false;
#if defined(__linux__)
  const int extended = acl_extended_fd(descriptor);
  if (extended < 0) return false;
  if (extended == 0) return true;
  AclHandle acl(acl_get_fd(descriptor));
  if (acl.value == nullptr) return false;
  acl_entry_t entry = nullptr;
  int cursor = ACL_FIRST_ENTRY;
  bool sawMask = false;
  bool sawNamedEntry = false;
  while (acl_get_entry(acl.value, cursor, &entry) == 1) {
    cursor = ACL_NEXT_ENTRY;
    acl_tag_t tag{};
    if (acl_get_tag_type(entry, &tag) != 0) return false;
    if (tag == ACL_USER || tag == ACL_GROUP) sawNamedEntry = true;
    if (tag != ACL_MASK) continue;
    acl_permset_t permissions{};
    if (acl_get_permset(entry, &permissions) != 0) return false;
    sawMask = true;
    if (acl_get_perm(permissions, ACL_READ) != 0
        || acl_get_perm(permissions, ACL_WRITE) != 0
        || acl_get_perm(permissions, ACL_EXECUTE) != 0) return false;
  }
  return !sawNamedEntry || sawMask;
#else
  bool present = false;
  std::string text;
  return accessAclText(descriptor, present, text) && !present;
#endif
}

bool copyMetadata(int source, int target, const struct stat &sourceInfo,
                  const std::string &sourceAcl, bool aclPresent) {
  if (fchown(target, sourceInfo.st_uid, sourceInfo.st_gid) != 0) return false;

#if defined(__APPLE__)
  if (aclPresent) {
    AclHandle acl(acl_get_fd_np(source, ACL_TYPE_EXTENDED));
    if (acl.value == nullptr || !setAccessAcl(target, acl.value)) return false;
  } else if (!clearAccessAcl(target)) {
    return false;
  }
#else
  AclHandle acl(acl_get_fd(source));
  if (acl.value == nullptr || !setAccessAcl(target, acl.value)) return false;
#endif

  if (fchmod(target, sourceInfo.st_mode & 07777) != 0) return false;
  struct stat targetInfo{};
  if (fstat(target, &targetInfo) != 0
      || targetInfo.st_uid != sourceInfo.st_uid
      || targetInfo.st_gid != sourceInfo.st_gid
      || (targetInfo.st_mode & 07777) != (sourceInfo.st_mode & 07777)) return false;

  bool targetAclPresent = false;
  std::string targetAcl;
  return accessAclText(target, targetAclPresent, targetAcl)
      && targetAclPresent == aclPresent && targetAcl == sourceAcl;
}

bool writeAll(int descriptor, const char *bytes, size_t length) {
  size_t offset = 0;
  while (offset < length) {
    const ssize_t count = write(descriptor, bytes + offset, length - offset);
    if (count < 0 && errno == EINTR) continue;
    if (count <= 0) return false;
    offset += static_cast<size_t>(count);
  }
  return true;
}

bool copyFileContents(int source, int target) {
  char buffer[64 * 1024];
  for (;;) {
    const ssize_t count = read(source, buffer, sizeof(buffer));
    if (count < 0 && errno == EINTR) continue;
    if (count < 0) return false;
    if (count == 0) return true;
    if (!writeAll(target, buffer, static_cast<size_t>(count))) return false;
  }
}

bool contentsEqual(int first, int second) {
  if (lseek(first, 0, SEEK_SET) < 0 || lseek(second, 0, SEEK_SET) < 0) return false;
  char left[64 * 1024];
  char right[64 * 1024];
  for (;;) {
    ssize_t leftCount;
    do { leftCount = read(first, left, sizeof(left)); } while (leftCount < 0 && errno == EINTR);
    ssize_t rightCount;
    do { rightCount = read(second, right, sizeof(right)); } while (rightCount < 0 && errno == EINTR);
    if (leftCount < 0 || rightCount < 0 || leftCount != rightCount) return false;
    if (leftCount == 0) return true;
    if (std::memcmp(left, right, static_cast<size_t>(leftCount)) != 0) return false;
  }
}

bool verifyOriginalUnchanged(const std::string &path, int original, int snapshot,
                             const struct stat &originalInfo, const std::string &originalAcl,
                             bool originalAclPresent) {
  struct stat current{};
  if (lstat(path.c_str(), &current) != 0 || !S_ISREG(current.st_mode)
      || current.st_dev != originalInfo.st_dev || current.st_ino != originalInfo.st_ino) return false;
  struct stat held{};
  if (fstat(original, &held) != 0 || held.st_uid != originalInfo.st_uid
      || held.st_gid != originalInfo.st_gid || (held.st_mode & 07777) != (originalInfo.st_mode & 07777)
      || !contentsEqual(original, snapshot)) return false;
  bool aclPresent = false;
  std::string currentAcl;
  return accessAclText(original, aclPresent, currentAcl)
      && aclPresent == originalAclPresent && currentAcl == originalAcl;
}

bool makePrivateDirectory(const std::string &path) {
  if (chmod(path.c_str(), 0700) != 0) return false;
  struct stat information{};
  if (lstat(path.c_str(), &information) != 0 || !S_ISDIR(information.st_mode)
      || information.st_uid != geteuid() || (information.st_mode & 0777) != 0700) return false;
#if defined(__APPLE__)
  int descriptor = open(path.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (descriptor < 0) return false;
  const bool cleared = clearAccessAcl(descriptor);
  close(descriptor);
  return cleared;
#else
  int descriptor = open(path.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (descriptor < 0) return false;
  const bool privateAcl = verifyOwnerOnly(descriptor, information);
  close(descriptor);
  return privateAcl;
#endif
}

void validate(const std::string &path) {
  struct stat target{};
  bool exists = false;
  if (!isRegularFileOrMissing(path, &target, exists)) writeJson(Outcome::kNotPublished, "The final configuration path must be a regular non-link file.");
  std::string directory = std::filesystem::path(path).parent_path().string();
  if (directory.empty()) directory = ".";
  for (;;) {
    struct stat parentInformation{};
    if (stat(directory.c_str(), &parentInformation) == 0) {
      if (!S_ISDIR(parentInformation.st_mode)) {
        writeJson(Outcome::kNotPublished, "The configuration parent path is not a directory.");
      }
      break;
    }
    if (errno != ENOENT) {
      writeJson(Outcome::kNotPublished, "The configuration parent path could not be inspected.");
    }
    const std::string parentPath = std::filesystem::path(directory).parent_path().string();
    const std::string parent = parentPath.empty() ? "." : parentPath;
    if (parent == directory) {
      writeJson(Outcome::kNotPublished, "The configuration parent path could not be resolved.");
    }
    directory = parent;
  }
  if (!isLocalFilesystem(directory)) writeJson(Outcome::kNotPublished, "The configuration filesystem is unsupported or could not be inspected.");
  writeJson(Outcome::kReady);
}

void publish(const std::string &path, const std::string *frame = nullptr) {
  const std::filesystem::path destination(path);
  std::error_code filesystemError;
  std::filesystem::create_directories(destination.parent_path(), filesystemError);
  if (filesystemError) writeJson(Outcome::kNotPublished, "The configuration parent directory could not be created.");

  const std::string parent = destination.parent_path().empty() ? "." : destination.parent_path().string();
  if (!isLocalFilesystem(parent)) writeJson(Outcome::kNotPublished, "The configuration filesystem is unsupported or could not be inspected.");

  struct stat originalInfo{};
  bool originalExists = false;
  if (!isRegularFileOrMissing(path, &originalInfo, originalExists)) writeJson(Outcome::kNotPublished, "The final configuration path must be a regular non-link file.");

  FileDescriptor parentFd(open(parent.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC));
  if (parentFd.value < 0) writeJson(Outcome::kNotPublished, "The configuration parent directory could not be opened.");
  const std::string baseName = destination.filename().string();
  FileDescriptor originalFd;
  std::string originalAcl;
  bool originalAclPresent = false;
  FileDescriptor snapshotFd;

  char stagingPattern[PATH_MAX];
  const int patternLength = std::snprintf(stagingPattern, sizeof(stagingPattern), "%s/.gpt-repo-config-stage-XXXXXX", parent.c_str());
  if (patternLength <= 0 || static_cast<size_t>(patternLength) >= sizeof(stagingPattern)) {
    writeJson(Outcome::kNotPublished, "The configuration path is too long for safe staging.");
  }
  char *createdDirectory = mkdtemp(stagingPattern);
  if (createdDirectory == nullptr) writeJson(Outcome::kNotPublished, "A private configuration staging directory could not be created.");
  const std::string stageDirectory(createdDirectory);
  if (!makePrivateDirectory(stageDirectory)) {
    std::filesystem::remove_all(stageDirectory, filesystemError);
    writeJson(Outcome::kNotPublished, "The configuration staging directory is not owner-only.");
  }
  FileDescriptor stageDirectoryFd(open(stageDirectory.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW));
  if (stageDirectoryFd.value < 0) {
    std::filesystem::remove_all(stageDirectory, filesystemError);
    writeJson(Outcome::kNotPublished, "The private staging directory could not be reopened safely.");
  }

  if (originalExists) {
    originalFd = FileDescriptor(openat(parentFd.value, baseName.c_str(), O_RDONLY | O_CLOEXEC | O_NOFOLLOW));
    struct stat opened{};
    if (originalFd.value < 0 || fstat(originalFd.value, &opened) != 0 || !S_ISREG(opened.st_mode)
        || opened.st_dev != originalInfo.st_dev || opened.st_ino != originalInfo.st_ino) {
      std::filesystem::remove_all(stageDirectory, filesystemError);
      writeJson(Outcome::kNotPublished, "The configuration file changed type or could not be opened safely.");
    }
    if (!accessAclText(originalFd.value, originalAclPresent, originalAcl)) {
      std::filesystem::remove_all(stageDirectory, filesystemError);
      writeJson(Outcome::kNotPublished, "The existing configuration access ACL could not be inspected.");
    }
    snapshotFd = FileDescriptor(openat(stageDirectoryFd.value, "original.snapshot",
                                       O_CREAT | O_EXCL | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0600));
    if (snapshotFd.value < 0 || fstat(snapshotFd.value, &opened) != 0
        || fchmod(snapshotFd.value, 0600) != 0 || (opened.st_mode & 0077) != 0
        || lseek(originalFd.value, 0, SEEK_SET) < 0
        || !copyFileContents(originalFd.value, snapshotFd.value)
        || fsync(snapshotFd.value) != 0) {
      std::filesystem::remove_all(stageDirectory, filesystemError);
      writeJson(Outcome::kNotPublished, "The original configuration could not be safely snapshotted.");
    }
  }

  FileDescriptor stagedFd(openat(stageDirectoryFd.value, "replacement.json",
                                 O_CREAT | O_EXCL | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0600));
  if (stagedFd.value < 0) {
    std::filesystem::remove_all(stageDirectory, filesystemError);
    writeJson(Outcome::kNotPublished, "The staged configuration file could not be created exclusively.");
  }
  struct stat stagedInfo{};
  if (fstat(stagedFd.value, &stagedInfo) != 0 || fchmod(stagedFd.value, 0600) != 0) {
    std::filesystem::remove_all(stageDirectory, filesystemError);
    writeJson(Outcome::kNotPublished, "The staged configuration file could not be made private.");
  }

  if (originalExists) {
    if (!copyMetadata(originalFd.value, stagedFd.value, originalInfo, originalAcl, originalAclPresent)) {
      std::filesystem::remove_all(stageDirectory, filesystemError);
      writeJson(Outcome::kNotPublished, "The existing configuration security metadata could not be preserved.");
    }
  } else {
    if (!clearAccessAcl(stagedFd.value) || fchmod(stagedFd.value, 0600) != 0
        || fstat(stagedFd.value, &stagedInfo) != 0 || !verifyOwnerOnly(stagedFd.value, stagedInfo)) {
      std::filesystem::remove_all(stageDirectory, filesystemError);
      writeJson(Outcome::kNotPublished, "The new configuration file is not effectively owner-only.");
    }
  }

  struct stat requiredStageInfo{};
  if (fstat(stageDirectoryFd.value, &requiredStageInfo) != 0
      || !verifyOwnerOnly(stageDirectoryFd.value, requiredStageInfo)) {
    std::filesystem::remove_all(stageDirectory, filesystemError);
    writeJson(Outcome::kNotPublished, "The private staging directory access could not be verified.");
  }

  if (frame) {
    if (!writeAll(stagedFd.value, frame->data(), frame->size())) {
      std::filesystem::remove_all(stageDirectory, filesystemError);
      writeJson(Outcome::kNotPublished, "Cannot stage the complete configuration.");
    }
  } else {
    char inputBuffer[64 * 1024];
    for (;;) {
      const ssize_t count = read(STDIN_FILENO, inputBuffer, sizeof(inputBuffer));
      if (count < 0 && errno == EINTR) continue;
      if (count < 0 || (count > 0 && !writeAll(stagedFd.value, inputBuffer, static_cast<size_t>(count)))) {
        std::filesystem::remove_all(stageDirectory, filesystemError);
        writeJson(Outcome::kNotPublished, "Configuration bytes could not be written to the protected staging file.");
      }
      if (count == 0) break;
    }
  }
  if (fsync(stagedFd.value) != 0) {
    std::filesystem::remove_all(stageDirectory, filesystemError);
    writeJson(Outcome::kNotPublished, "The staged configuration file could not be synchronized.");
  }
  if (originalExists && fchmod(stagedFd.value, originalInfo.st_mode & 07777) != 0) {
    std::filesystem::remove_all(stageDirectory, filesystemError);
    writeJson(Outcome::kNotPublished, "The staged configuration mode could not be verified after writing.");
  }
  struct stat finalStageInfo{};
  if (fstat(stagedFd.value, &finalStageInfo) != 0
      || (originalExists && (finalStageInfo.st_uid != originalInfo.st_uid
          || finalStageInfo.st_gid != originalInfo.st_gid
          || (finalStageInfo.st_mode & 07777) != (originalInfo.st_mode & 07777)))
      || (!originalExists && !verifyOwnerOnly(stagedFd.value, finalStageInfo))) {
    std::filesystem::remove_all(stageDirectory, filesystemError);
    writeJson(Outcome::kNotPublished, "The staged configuration security metadata changed during writing.");
  }
  if (originalExists) {
    bool stagedAclPresent = false;
    std::string stagedAcl;
    if (!accessAclText(stagedFd.value, stagedAclPresent, stagedAcl)
        || stagedAclPresent != originalAclPresent || stagedAcl != originalAcl) {
      std::filesystem::remove_all(stageDirectory, filesystemError);
      writeJson(Outcome::kNotPublished, "The staged configuration ACL changed during writing.");
    }
  }

#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
  const char *testFault = std::getenv("GPT_REPO_CONFIG_PUBLISHER_TEST_FAULT");
  if (testFault != nullptr && std::strcmp(testFault, "fail-before-publish") == 0) {
    std::filesystem::remove_all(stageDirectory, filesystemError);
    writeJson(Outcome::kNotPublished, "Injected prepublication failure; original was not replaced.");
  }
  if (testFault != nullptr && std::strcmp(testFault, "stall-before-publish") == 0) sleep(5);
  if (testFault != nullptr && std::strcmp(testFault, "terminate-before-publish") == 0) _exit(86);
#endif

  if (renameat(stageDirectoryFd.value, "replacement.json", parentFd.value, baseName.c_str()) != 0) {
    const bool unchanged = !originalExists
      ? (faccessat(parentFd.value, baseName.c_str(), F_OK, AT_SYMLINK_NOFOLLOW) != 0 && errno == ENOENT)
      : verifyOriginalUnchanged(path, originalFd.value, snapshotFd.value, originalInfo, originalAcl, originalAclPresent);
    std::filesystem::remove_all(stageDirectory, filesystemError);
    if (unchanged) writeJson(Outcome::kNotPublished, "The native replacement failed and the original configuration was verified unchanged.");
    writeJson(Outcome::kIndeterminate, "The native replacement failed and the original configuration could not be verified unchanged.");
  }

#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
  if (testFault != nullptr && std::strcmp(testFault, "terminate-after-publish") == 0) _exit(86);
#endif

  struct stat publishedInfo{};
  if (fstatat(parentFd.value, baseName.c_str(), &publishedInfo, AT_SYMLINK_NOFOLLOW) != 0
      || !S_ISREG(publishedInfo.st_mode) || publishedInfo.st_dev != finalStageInfo.st_dev
      || publishedInfo.st_ino != finalStageInfo.st_ino || fsync(parentFd.value) != 0) {
    std::filesystem::remove_all(stageDirectory, filesystemError);
    writeJson(Outcome::kIndeterminate, "Replacement returned success but the published file or directory sync could not be verified.");
  }

#if defined(GPT_REPO_CONFIG_PUBLISHER_TESTING)
  if (testFault != nullptr && std::strcmp(testFault, "output-overflow-after-publish") == 0) {
    char overflow[16 * 1024];
    std::memset(overflow, 'x', sizeof(overflow));
    for (int index = 0; index < 64; ++index) {
      if (std::fwrite(overflow, 1, sizeof(overflow), stdout) != sizeof(overflow)) break;
    }
    std::fflush(stdout);
  }
  if (testFault != nullptr && std::strcmp(testFault, "cleanup-warning") == 0) {
    writeJson(Outcome::kPublishedCleanupWarning, "Injected staging cleanup failure after confirmed publication.");
  }
#endif

  std::error_code cleanupError;
  std::filesystem::remove_all(stageDirectory, cleanupError);
  if (cleanupError) writeJson(Outcome::kPublishedCleanupWarning, "Configuration was saved, but the private staging directory could not be removed.");
  writeJson(Outcome::kPublished);
}

}  // namespace

int main(int argc, char **argv) {
  try {
    if (argc != 3 || argv[2][0] != '/')
      writeJson(Outcome::kNotPublished, "Expected an operation and absolute path.");
    const std::string path(argv[2]);
    if (std::strcmp(argv[1], "--validate") == 0) validate(path);
    if (std::strcmp(argv[1], "--publish") == 0) publish(path);
    const bool offline = std::strcmp(argv[1], "--offline") == 0;
    if (!offline && std::strcmp(argv[1], "--own") != 0)
      writeJson(Outcome::kNotPublished, "Unsupported configuration operation.");

    const auto parent = std::filesystem::path(path).parent_path();
    std::error_code error;
    std::filesystem::create_directories(parent, error);
    if (error || !isLocalFilesystem(parent.string()))
      writeJson(Outcome::kNotPublished, "Cannot establish local registry ownership.");

    // Never unlink the sibling. Replacement changes the registry inode, and
    // unlinking a locked file would allow a second owner on a different inode.
    const std::string lockPath = path + ".gpt-repo.lock";
    FileDescriptor lock(open(lockPath.c_str(), O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, 0600));
    struct stat info{};
    if (lock.value < 0 || fstat(lock.value, &info) != 0 || !S_ISREG(info.st_mode)
        || info.st_uid != geteuid() || info.st_nlink != 1 || info.st_size != 0)
      writeJson(Outcome::kNotPublished, "Cannot open the registry ownership file.");
    // Byte zero reserves the registry for one server or a group of offline
    // editors. Byte one admits exactly one of those editors before its read.
    struct flock range{};
    range.l_type = offline ? F_RDLCK : F_WRLCK;
    range.l_whence = SEEK_SET;
    range.l_len = 1;
    if (fcntl(lock.value, F_SETLK, &range) != 0) {
      if (errno != EACCES && errno != EAGAIN) writeJson(Outcome::kNotPublished, "Cannot lock the registry.");
      std::puts("{\"outcome\":\"busy\"}");
      return 2;
    }
    if (offline) {
      range.l_type = F_WRLCK;
      range.l_start = 1;
      if (fcntl(lock.value, F_SETLKW, &range) != 0)
        writeJson(Outcome::kNotPublished, "Cannot acquire exclusive offline ownership.");
    }
    return servePublisher([&](const std::string &bytes) {
      try {
        struct stat current{};
        if (lstat(lockPath.c_str(), &current) != 0 || info.st_dev != current.st_dev || info.st_ino != current.st_ino)
          writeJson(Outcome::kNotPublished, "The registry ownership path changed.");
        publish(path, &bytes);
      } catch (const Completed &) { /* response flushed */ }
    });
  } catch (const Completed &result) {
    return result.code;
  }
}
