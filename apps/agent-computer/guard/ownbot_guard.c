// The agent-computer's Linux guard: a tiny N-API module the API loads before
// it reads its token or serves anything. Exposes only:
//   disableDump()                      prctl(PR_SET_DUMPABLE, 0): /proc/<api>/{environ,mem,fd} become
//                                      root-owned, so a shell of the same UID cannot read the token
//                                      or ptrace the API.
//   isDumpable() -> number             prctl(PR_GET_DUMPABLE): checked after disableDump.
//   openBeneath(dirfd, path, flags, mode) -> fd
//                                      openat2 anchored at `dirfd` with RESOLVE_BENEATH |
//                                      RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV:
//                                      no `..` escape, no symlinks are followed,
//                                      no /proc magic link, no other mount. Atomic: the kernel resolves
//                                      and opens in one step, so a symlink swapped in between a check and
//                                      the open cannot redirect it. O_CLOEXEC and O_NOFOLLOW are
//                                      always added. O_NONBLOCK prevents FIFO opens from blocking
//                                      unless this is already a metadata-only O_PATH open.
//   probe() -> boolean                 whether openat2 with these flags works on this kernel.
// Errors are thrown as Error with `code` = the errno name (ENOENT, ELOOP, EXDEV, ...). Nothing else is
// exposed: no exec, no chmod/chown, no capabilities. Built by an explicit Dockerfile step, never by an
// npm/pnpm lifecycle script.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/openat2.h>
#include <node_api.h>
#include <stdint.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>

#define GUARD_PATH_MAX 1024

static const uint64_t GUARD_RESOLVE = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV;
static const int GUARD_ALLOWED_FLAGS = O_RDONLY | O_WRONLY | O_RDWR | O_CREAT | O_EXCL | O_TRUNC | O_APPEND | O_DIRECTORY | O_PATH;

static napi_value throw_errno(napi_env env, int code) {
  const char* name = "EIO";
  switch (code) {
    case ENOENT: name = "ENOENT"; break;
    case ELOOP: name = "ELOOP"; break;
    case EXDEV: name = "EXDEV"; break;
    case EACCES: name = "EACCES"; break;
    case EPERM: name = "EPERM"; break;
    case EEXIST: name = "EEXIST"; break;
    case EISDIR: name = "EISDIR"; break;
    case ENOTDIR: name = "ENOTDIR"; break;
    case ENXIO: name = "ENXIO"; break;
    case ENOSPC: name = "ENOSPC"; break;
    case ENAMETOOLONG: name = "ENAMETOOLONG"; break;
    case ENOSYS: name = "ENOSYS"; break;
    case EINVAL: name = "EINVAL"; break;
    case EAGAIN: name = "EAGAIN"; break;
    case EMFILE: name = "EMFILE"; break;
    default: break;
  }
  napi_throw_error(env, name, name);
  return NULL;
}

static napi_value disable_dump(napi_env env, napi_callback_info info) {
  (void)info;
  if (prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0) return throw_errno(env, errno);
  return NULL;
}

static napi_value is_dumpable(napi_env env, napi_callback_info info) {
  (void)info;
  int value = prctl(PR_GET_DUMPABLE, 0, 0, 0, 0);
  if (value < 0) return throw_errno(env, errno);
  napi_value result;
  napi_create_int32(env, value, &result);
  return result;
}

static long guard_openat2(int dirfd, const char* path, int flags, int mode) {
  struct open_how how;
  memset(&how, 0, sizeof how);
  how.flags = (uint64_t)(flags | O_CLOEXEC | O_NOFOLLOW);
  if (!(flags & O_PATH)) how.flags |= O_NONBLOCK;
  how.mode = (flags & O_CREAT) ? (uint64_t)mode : 0;
  how.resolve = GUARD_RESOLVE;
  return syscall(SYS_openat2, dirfd, path, &how, sizeof how);
}

static napi_value open_beneath(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc != 4) return throw_errno(env, EINVAL);
  int32_t dirfd, flags, mode;
  if (napi_get_value_int32(env, argv[0], &dirfd) != napi_ok || dirfd < 0) return throw_errno(env, EINVAL);
  if (napi_get_value_int32(env, argv[2], &flags) != napi_ok) return throw_errno(env, EINVAL);
  if (napi_get_value_int32(env, argv[3], &mode) != napi_ok || mode < 0 || mode > 0777) return throw_errno(env, EINVAL);
  if ((flags & ~GUARD_ALLOWED_FLAGS) != 0) return throw_errno(env, EINVAL);
  char path[GUARD_PATH_MAX + 1];
  size_t length = 0;
  if (napi_get_value_string_utf8(env, argv[1], path, sizeof path, &length) != napi_ok) return throw_errno(env, EINVAL);
  // A longer path was cut by N-API: refuse it rather than open a prefix. An embedded NUL as well.
  if (length == 0 || length >= GUARD_PATH_MAX || strlen(path) != length || path[0] == '/') return throw_errno(env, EINVAL);
  long fd = guard_openat2(dirfd, path, flags, mode);
  if (fd < 0) return throw_errno(env, errno);
  napi_value result;
  napi_create_int32(env, (int32_t)fd, &result);
  return result;
}

static napi_value probe(napi_env env, napi_callback_info info) {
  (void)info;
  int root = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  int works = 0;
  if (root >= 0) {
    long fd = guard_openat2(root, ".", O_RDONLY | O_DIRECTORY, 0);
    if (fd >= 0) {
      works = 1;
      close((int)fd);
    }
    close(root);
  }
  napi_value result;
  napi_get_boolean(env, works == 1, &result);
  return result;
}

static napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor properties[] = {
    {"disableDump", NULL, disable_dump, NULL, NULL, NULL, napi_enumerable, NULL},
    {"isDumpable", NULL, is_dumpable, NULL, NULL, NULL, napi_enumerable, NULL},
    {"openBeneath", NULL, open_beneath, NULL, NULL, NULL, napi_enumerable, NULL},
    {"probe", NULL, probe, NULL, NULL, NULL, napi_enumerable, NULL},
  };
  if (napi_define_properties(env, exports, sizeof properties / sizeof properties[0], properties) != napi_ok) return NULL;
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
