#define _GNU_SOURCE

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/landlock.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

/* The Bookworm build headers predate some of the kernel's Landlock ABI. */
#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)
#endif
#ifndef LANDLOCK_ACCESS_FS_IOCTL_DEV
#define LANDLOCK_ACCESS_FS_IOCTL_DEV (1ULL << 15)
#endif
#ifndef LANDLOCK_ACCESS_FS_RESOLVE_UNIX
#define LANDLOCK_ACCESS_FS_RESOLVE_UNIX (1ULL << 16)
#endif
#ifndef LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET
#define LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET (1ULL << 0)
#define LANDLOCK_SCOPE_SIGNAL (1ULL << 1)
#endif

struct ruleset_attr {
    uint64_t handled_access_fs;
    uint64_t handled_access_net;
    uint64_t scoped;
};

/* The image account and COMMAND_ENV both use /workspace as their home. */
static const char workspace[] = "/workspace";
static const char *const private_paths[] = {
    "/opt/ownbot/provider-home", /* Private login, API key and Team CLI state. */
    "/opt/ownbot/team-login", /* Team provider credentials. */
    "/opt/ownbot/desktop-run", /* Xauthority, screen targets and broker sockets. */
    "/var/lib/ownbot-desktop", /* Browser profile and private desktop state. */
};

static _Noreturn void fail(const char *reason)
{
    fprintf(stderr, "ownbot-jail: %s\n", reason);
    exit(126);
}

static bool beneath(const char *path, const char *parent)
{
    size_t len = strlen(parent);
    return strcmp(parent, "/") == 0 ||
           (strncmp(path, parent, len) == 0 && (path[len] == '/' || path[len] == '\0'));
}

static bool overlaps_private_path(const char *path)
{
    for (size_t i = 0; i < sizeof(private_paths) / sizeof(private_paths[0]); i++) {
        if (beneath(path, private_paths[i]) || beneath(private_paths[i], path))
            return true;
    }
    return false;
}

static void add_rule(int ruleset, int path_fd, uint64_t access)
{
    struct landlock_path_beneath_attr rule = { .allowed_access = access, .parent_fd = path_fd };
    if (syscall(SYS_landlock_add_rule, ruleset, LANDLOCK_RULE_PATH_BENEATH, &rule, 0) < 0)
        fail("could not add Landlock rule");
}

static void allow_path(int ruleset, const char *path, uint64_t access, int flags, bool optional)
{
    int path_fd = open(path, O_PATH | O_CLOEXEC | flags);
    if (path_fd < 0) {
        if (optional && errno == ENOENT)
            return;
        fail("could not open allowlisted path");
    }
    struct stat st;
    if (fstat(path_fd, &st) < 0)
        fail("could not inspect allowlisted path");
    if (!S_ISLNK(st.st_mode)) {
        /* Check the resolved path of the same fd that will anchor the rule. */
        char link[64], resolved[PATH_MAX];
        snprintf(link, sizeof(link), "/proc/self/fd/%d", path_fd);
        ssize_t len = readlink(link, resolved, sizeof(resolved) - 1);
        if (len < 0 || (size_t)len >= sizeof(resolved) - 1)
            fail("could not resolve allowlisted path");
        resolved[len] = '\0';
        if (overlaps_private_path(resolved))
            fail("allowlist overlaps a protected path");
        if (!S_ISDIR(st.st_mode))
            access &= LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE |
                      LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE;
        add_rule(ruleset, path_fd, access);
    }
    close(path_fd);
}

static void allow_opt_children(int ruleset, const char *path, uint64_t access)
{
    DIR *directory = opendir(path);
    if (!directory)
        fail("could not open /opt allowlist directory");
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(directory);
        if (!entry) {
            if (errno != 0)
                fail("could not read /opt allowlist directory");
            break;
        }
        if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0)
            continue;
        char child[PATH_MAX];
        int len = snprintf(child, sizeof(child), "%s/%s", path, entry->d_name);
        if (len < 0 || (size_t)len >= sizeof(child))
            fail("/opt allowlist path is too long");
        /* Grant the children separately so a parent rule cannot expose secrets. */
        if (strcmp(child, "/opt/ownbot") == 0)
            allow_opt_children(ruleset, child, access);
        else if (!overlaps_private_path(child))
            allow_path(ruleset, child, access, O_NOFOLLOW, false);
    }
    closedir(directory);
}

int main(int argc, char **argv)
{
    int program = 1;
    while (program < argc && strcmp(argv[program], "--") != 0) {
        if (program + 1 >= argc || strcmp(argv[program + 1], "--") == 0 ||
            (strcmp(argv[program], "--write") != 0 && strcmp(argv[program], "--read") != 0))
            fail("usage: ownbot-jail [--write DIR]... [--read DIR]... -- PROGRAM [ARGS...]");
        program += 2;
    }
    if (++program >= argc || argv[program][0] == '\0')
        fail("usage: ownbot-jail [--write DIR]... [--read DIR]... -- PROGRAM [ARGS...]");

    if (prctl(PR_SET_NO_NEW_PRIVS, 1L, 0L, 0L, 0L) < 0)
        fail("could not set no_new_privs");
    long abi = syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
    if (abi < 1)
        fail("Landlock is unavailable");

    struct ruleset_attr attr = { .handled_access_fs = (LANDLOCK_ACCESS_FS_MAKE_SYM << 1) - 1 };
    if (abi >= 2) attr.handled_access_fs |= LANDLOCK_ACCESS_FS_REFER;
    if (abi >= 3) attr.handled_access_fs |= LANDLOCK_ACCESS_FS_TRUNCATE;
    if (abi >= 5) attr.handled_access_fs |= LANDLOCK_ACCESS_FS_IOCTL_DEV;
    if (abi >= 6) attr.scoped = LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET | LANDLOCK_SCOPE_SIGNAL;
    if (abi >= 9) attr.handled_access_fs |= LANDLOCK_ACCESS_FS_RESOLVE_UNIX;

    size_t size = abi >= 6 ? sizeof(attr) : sizeof(attr.handled_access_fs);
    int ruleset = (int)syscall(SYS_landlock_create_ruleset, &attr, size, 0);
    if (ruleset < 0)
        fail("could not create Landlock ruleset");

    const uint64_t read_only = LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR;
    const uint64_t read_exec = read_only | LANDLOCK_ACCESS_FS_EXECUTE;
    const uint64_t write = attr.handled_access_fs &
        ~(LANDLOCK_ACCESS_FS_IOCTL_DEV | LANDLOCK_ACCESS_FS_RESOLVE_UNIX);
    for (int i = 1; i < program - 1; i += 2) {
        if (overlaps_private_path(argv[i + 1]))
            fail("allowlist overlaps a protected path");
        allow_path(ruleset, argv[i + 1], strcmp(argv[i], "--write") == 0 ? write : read_exec,
                   O_DIRECTORY, false);
    }
    const char *const system_dirs[] = { "/usr", "/bin", "/lib", "/etc" };
    for (size_t i = 0; i < sizeof(system_dirs) / sizeof(system_dirs[0]); i++)
        allow_path(ruleset, system_dirs[i], read_exec, O_DIRECTORY, false);
    allow_path(ruleset, "/lib64", read_exec, O_DIRECTORY, true);
    allow_opt_children(ruleset, "/opt", read_exec);
    allow_path(ruleset, workspace, write, O_DIRECTORY, false);
    allow_path(ruleset, "/tmp", write, O_DIRECTORY, false);
    allow_path(ruleset, "/dev/null", write, 0, false);
    allow_path(ruleset, "/dev/urandom", read_exec, 0, false);
    allow_path(ruleset, "/dev/zero", read_exec, 0, false);
    allow_path(ruleset, "/dev/tty", read_exec, 0, true);

    allow_path(ruleset, "/dev/shm", write, O_DIRECTORY, true);
    /* Landlock denies ptrace-mode access (environ, mem, fd, root) to processes outside the domain. */
    allow_path(ruleset, "/proc", read_only, O_DIRECTORY, false);
    allow_path(ruleset, "/sys", read_only, O_DIRECTORY, true);
    if (syscall(SYS_landlock_restrict_self, ruleset, 0) < 0)
        fail("could not apply Landlock ruleset");
    close(ruleset);

    execve(argv[program], &argv[program], environ);
    fail("could not execute program");
}
