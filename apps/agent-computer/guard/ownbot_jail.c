#define _GNU_SOURCE

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/capability.h>
#include <linux/landlock.h>
#include <sched.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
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
static const char terminal_sockets[] = "/run/ownbot-terminal";
static const char *const private_paths[] = {
    "/opt/ownbot/provider-home", /* Private login, API key and Team CLI state. */
    "/opt/ownbot/team-login", /* Team provider credentials. */
    "/var/lib/ownbot-desktop", /* Browser profile and private desktop state. */
    terminal_sockets, /* Sockets of servers the owner's Terminal starts (tmux): its own only. */
};
static const char usage[] =
    "usage: ownbot-jail --probe | [--terminal] [--script-fd] [--write DIR]... [--read DIR]... -- PROGRAM [ARGS...]";

/* The owner's Terminal reaches its own tmux sockets and keeps the daemons it starts. A nested jail
 * cannot widen access: Landlock only narrows, and a namespace sees the outer jail's masks. */
static bool terminal_mode;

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
                      LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE | LANDLOCK_ACCESS_FS_IOCTL_DEV;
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

static void apply_landlock(long abi, int options, int program, char **argv)
{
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

    /* Unix sockets in reachable directories keep working (tmux, local databases, the desktop
     * broker). File permissions and the broker key still guard the desktop sockets. */
    const uint64_t connect_unix = attr.handled_access_fs & LANDLOCK_ACCESS_FS_RESOLVE_UNIX;
    const uint64_t read_only = LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR;
    const uint64_t read_exec = read_only | LANDLOCK_ACCESS_FS_EXECUTE | connect_unix;
    const uint64_t write = attr.handled_access_fs & ~LANDLOCK_ACCESS_FS_IOCTL_DEV;
    for (int i = options; i < program - 1; i += 2) {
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
    allow_path(ruleset, "/dev/shm", write, O_DIRECTORY, true);

    /* tmux needs the PTY master and slave. Landlock cannot give a command a private devpts,
     * so a command can also open the owner's jailed Terminal's PTY. */
    const uint64_t tty = LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE |
                         (attr.handled_access_fs & LANDLOCK_ACCESS_FS_IOCTL_DEV);
    allow_path(ruleset, "/dev/ptmx", tty, 0, false);
    allow_path(ruleset, "/dev/pts", tty | LANDLOCK_ACCESS_FS_READ_DIR, O_DIRECTORY, false);
    allow_path(ruleset, "/dev/tty", tty, 0, true);

    if (terminal_mode) {
        /* A protected path for every other command, so allow_path would refuse it. */
        int sockets = open(terminal_sockets, O_PATH | O_CLOEXEC | O_DIRECTORY | O_NOFOLLOW);
        if (sockets < 0)
            fail("could not open the Terminal socket directory");
        add_rule(ruleset, sockets, write);
        close(sockets);
    }
    /* Landlock denies ptrace-mode access (environ, mem, fd, root) to processes outside the domain. */
    allow_path(ruleset, "/proc", read_only, O_DIRECTORY, false);
    allow_path(ruleset, "/sys", read_only, O_DIRECTORY, true);
    if (syscall(SYS_landlock_restrict_self, ruleset, 0) < 0)
        fail("could not apply Landlock ruleset");
    close(ruleset);
}

static bool write_mapping(const char *path, const char *value)
{
    int fd = open(path, O_WRONLY | O_CLOEXEC);
    if (fd < 0)
        return false;
    size_t len = strlen(value);
    bool written = write(fd, value, len) == (ssize_t)len;
    close(fd);
    return written;
}

static bool map_identity(uid_t uid, gid_t gid)
{
    char uid_map[64], gid_map[64];
    snprintf(uid_map, sizeof(uid_map), "%lu %lu 1\n", (unsigned long)uid, (unsigned long)uid);
    snprintf(gid_map, sizeof(gid_map), "%lu %lu 1\n", (unsigned long)gid, (unsigned long)gid);
    return write_mapping("/proc/self/uid_map", uid_map) &&
           write_mapping("/proc/self/setgroups", "deny\n") &&
           write_mapping("/proc/self/gid_map", gid_map);
}

static bool close_inherited_fds(int setup_fd, bool script_fd)
{
    DIR *directory = opendir("/proc/self/fd");
    if (!directory)
        return false;
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(directory);
        if (!entry) {
            bool done = errno == 0;
            closedir(directory);
            return done;
        }
        long fd = strtol(entry->d_name, NULL, 10);
        if (fd >= (script_fd ? 4 : 3) && fd != setup_fd && fd != dirfd(directory))
            close((int)fd);
    }
}

static bool mask_private_mounts(void)
{
    char cwd[PATH_MAX];
    if (!getcwd(cwd, sizeof(cwd)))
        return false;
    if (mount(NULL, "/", NULL, MS_REC | MS_PRIVATE, NULL) < 0)
        return false;
    const unsigned long flags = MS_RDONLY | MS_NOSUID | MS_NODEV | MS_NOEXEC;
    for (size_t i = 0; i < sizeof(private_paths) / sizeof(private_paths[0]); i++) {
        struct stat st;
        if (terminal_mode && private_paths[i] == terminal_sockets)
            continue;
        if (beneath(cwd, private_paths[i]) && chdir(workspace) < 0)
            return false;
        if (lstat(private_paths[i], &st) < 0) {
            if (errno == ENOENT)
                continue;
            return false;
        }
        if (!S_ISDIR(st.st_mode) || mount("tmpfs", private_paths[i], "tmpfs", flags, "mode=0555,size=4k") < 0)
            return false;
    }
    /* A private devpts instance: the command gets its own terminals (tmux) and cannot open the
     * owner's Terminal or any other pseudo-terminal of the computer. */
    struct stat ptmx;
    if (mount("devpts", "/dev/pts", "devpts", MS_NOSUID | MS_NOEXEC, "newinstance,ptmxmode=0666,mode=0620") < 0 ||
        lstat("/dev/ptmx", &ptmx) < 0 ||
        (!S_ISLNK(ptmx.st_mode) && mount("/dev/pts/ptmx", "/dev/ptmx", NULL, MS_BIND, NULL) < 0))
        return false;
    return mount("proc", "/proc", "proc", flags, NULL) == 0;
}

static bool drop_namespace_caps(void)
{
    for (int cap = 0; ; cap++) {
        int present = prctl(PR_CAPBSET_READ, cap, 0L, 0L, 0L);
        if (present < 0) {
            if (errno != EINVAL || cap == 0)
                return false;
            break;
        }
        if (present && prctl(PR_CAPBSET_DROP, cap, 0L, 0L, 0L) < 0)
            return false;
    }
    struct __user_cap_header_struct header = { .version = _LINUX_CAPABILITY_VERSION_3 };
    struct __user_cap_data_struct empty[_LINUX_CAPABILITY_U32S_3] = { 0 };
    return syscall(SYS_capset, &header, empty) == 0;
}

/* The Terminal ends for its viewer once only the shell's daemons hold it. The jail's own processes
 * outlive the shell to keep those daemons, so they let go of the terminal. */
static bool release_terminal(void)
{
    int null = open("/dev/null", O_RDWR | O_CLOEXEC);
    if (null < 0)
        return false;
    bool released = dup2(null, 0) == 0 && dup2(null, 1) == 1 && dup2(null, 2) == 2;
    close(null);
    return released;
}

static const int relayed_signals[] = { SIGHUP, SIGINT, SIGQUIT, SIGTERM };
static volatile sig_atomic_t relay_pid;
static volatile sig_atomic_t received_signal;

static void relay_signal(int signal)
{
    int saved_errno = errno;
    received_signal = signal;
    if (relay_pid > 0)
        kill(relay_pid, signal);
    errno = saved_errno;
}

static int wait_for(pid_t child, bool reap)
{
    int status;
    for (;;) {
        pid_t waited = waitpid(reap ? -1 : child, &status, 0);
        if (waited == child)
            return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
        if (waited < 0 && errno != EINTR)
            return 126;
    }
}

struct namespace_setup {
    int pipe[2];
    uid_t uid;
    gid_t gid;
    bool script_fd;
    char **command;
    sigset_t signal_mask;
};

/* PID 1 stays trusted and reaps children. Its death tears down the command's PID namespace. */
static int namespace_init(void *data)
{
    const struct namespace_setup *setup = data;
    close(setup->pipe[0]);
    if (prctl(PR_SET_PDEATHSIG, SIGKILL, 0L, 0L, 0L) < 0 ||
        !map_identity(setup->uid, setup->gid) ||
        !close_inherited_fds(setup->pipe[1], setup->script_fd) ||
        !mask_private_mounts() || !drop_namespace_caps() ||
        prctl(PR_SET_DUMPABLE, 0L, 0L, 0L, 0L) < 0)
        return 126;

    pid_t child = setup->command ? fork() : 0;
    if (child < 0)
        return 126;
    if (child > 0 && terminal_mode && !release_terminal())
        return 126;
    if (child == 0) {
        // A dead launcher leaves no pipe reader, including if it died before PDEATHSIG was set.
        if (write(setup->pipe[1], "1", 1) != 1)
            return 126;
        close(setup->pipe[1]);
        if (!setup->command)
            return 0;
        for (size_t i = 0; i < sizeof(relayed_signals) / sizeof(relayed_signals[0]); i++)
            signal(relayed_signals[i], SIG_DFL);
        sigprocmask(SIG_SETMASK, &setup->signal_mask, NULL);
        execve(setup->command[0], setup->command, environ);
        fail("could not execute program");
    }

    close(setup->pipe[1]);
    relay_pid = child;
    sigprocmask(SIG_SETMASK, &setup->signal_mask, NULL);
    int status = wait_for(child, true);
    /* Daemons the owner starts (tmux new -d) end with this namespace, so wait for them too. */
    while (terminal_mode && (waitpid(-1, NULL, 0) >= 0 || errno == EINTR))
        continue;
    return status;
}

/* The launcher stays outside the new namespaces so even a partial setup can be discarded. */
static bool try_namespace(char **command, bool script_fd)
{
    struct namespace_setup setup = { .uid = getuid(), .gid = getgid(), .script_fd = script_fd, .command = command };
    if (pipe2(setup.pipe, O_CLOEXEC) < 0)
        return false;
    const struct sigaction relay = { .sa_handler = relay_signal, .sa_flags = SA_RESTART };
    const struct sigaction default_child = { .sa_handler = SIG_DFL };
    struct sigaction previous_child;
    struct sigaction previous[sizeof(relayed_signals) / sizeof(relayed_signals[0])];
    sigset_t blocked;
    sigemptyset(&blocked);
    for (size_t i = 0; i < sizeof(relayed_signals) / sizeof(relayed_signals[0]); i++)
        sigaddset(&blocked, relayed_signals[i]);
    sigprocmask(SIG_BLOCK, &blocked, &setup.signal_mask);
    sigaction(SIGCHLD, &default_child, &previous_child);
    for (size_t i = 0; i < sizeof(relayed_signals) / sizeof(relayed_signals[0]); i++)
        sigaction(relayed_signals[i], &relay, &previous[i]);

    _Alignas(16) char stack[64 * 1024];
    pid_t init = clone(namespace_init, stack + sizeof(stack), CLONE_NEWUSER | CLONE_NEWNS | CLONE_NEWPID | SIGCHLD, &setup);
    close(setup.pipe[1]);
    bool configured = false;
    if (init > 0) {
        relay_pid = init;
        sigprocmask(SIG_SETMASK, &setup.signal_mask, NULL);
        char ready;
        configured = read(setup.pipe[0], &ready, 1) == 1;
        if (configured && command && terminal_mode && !release_terminal())
            kill(init, SIGKILL);
        int status = wait_for(init, false);
        if (configured && command)
            exit(status);
        if (received_signal || status >= 128)
            exit(received_signal ? 128 + received_signal : status);
        sigprocmask(SIG_BLOCK, &blocked, NULL);
    }
    close(setup.pipe[0]);
    sigaction(SIGCHLD, &previous_child, NULL);
    for (size_t i = 0; i < sizeof(relayed_signals) / sizeof(relayed_signals[0]); i++)
        sigaction(relayed_signals[i], &previous[i], NULL);
    sigprocmask(SIG_SETMASK, &setup.signal_mask, NULL);
    return configured;
}

int main(int argc, char **argv)
{
    bool probe = argc == 2 && strcmp(argv[1], "--probe") == 0;
    terminal_mode = argc > 1 && strcmp(argv[1], "--terminal") == 0;
    int options = terminal_mode ? 2 : 1;
    bool script_fd = argc > options && strcmp(argv[options], "--script-fd") == 0;
    options += script_fd;
    int program = options;
    if (!probe) {
        while (program < argc && strcmp(argv[program], "--") != 0) {
            if (program + 1 >= argc || strcmp(argv[program + 1], "--") == 0 ||
                (strcmp(argv[program], "--write") != 0 && strcmp(argv[program], "--read") != 0))
                fail(usage);
            if (overlaps_private_path(argv[program + 1]))
                fail("allowlist overlaps a protected path");
            program += 2;
        }
        if (++program >= argc || argv[program][0] == '\0')
            fail(usage);
    }

    if (prctl(PR_SET_NO_NEW_PRIVS, 1L, 0L, 0L, 0L) < 0) {
        if (probe) {
            puts("none");
            return 0;
        }
        fail("could not set no_new_privs");
    }
    const char *jail = getenv("SANDBOX_SHELL_JAIL");
    long abi = jail && strcmp(jail, "namespace") == 0 ? -1 :
        syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
    if (probe) {
        puts(abi >= 1 ? "landlock" : try_namespace(NULL, false) ? "namespace" : "none");
        return 0;
    }
    if (abi >= 1) {
        apply_landlock(abi, options, program, argv);
    } else {
        try_namespace(&argv[program], script_fd);
        const char *policy = getenv("SANDBOX_SHELL_ISOLATION");
        if (policy && strcmp(policy, "best-effort") != 0)
            fail("shell isolation is unavailable");
    }

    execve(argv[program], &argv[program], environ);
    fail("could not execute program");
}
