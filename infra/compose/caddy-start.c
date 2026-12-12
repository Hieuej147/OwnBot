#define _GNU_SOURCE
#include <grp.h>
#include <linux/capability.h>
#include <stdio.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>

/* Preserve low-port binding on the host network while changing to an unprivileged identity. */
int main(int argc, char **argv)
{
    const uid_t caddy_uid = 10001;
    const gid_t caddy_gid = 10001;
    const unsigned int bind_service = 1U << CAP_NET_BIND_SERVICE;
    struct __user_cap_header_struct header = { .version = _LINUX_CAPABILITY_VERSION_3 };
    struct __user_cap_data_struct capabilities[_LINUX_CAPABILITY_U32S_3] = {
        { .permitted = bind_service, .inheritable = bind_service },
    };

    if (argc < 2) {
        fputs("OwnBot Caddy startup requires a Caddy command.\n", stderr);
        return 1;
    }
    if (prctl(PR_SET_KEEPCAPS, 1L, 0L, 0L, 0L) == -1 ||
        setgroups(0, NULL) == -1 || setgid(caddy_gid) == -1 || setuid(caddy_uid) == -1 ||
        syscall(SYS_capset, &header, capabilities) == -1 ||
        prctl(PR_CAP_AMBIENT, (long) PR_CAP_AMBIENT_RAISE, (long) CAP_NET_BIND_SERVICE, 0L, 0L) == -1) {
        perror("OwnBot Caddy could not drop startup privileges");
        return 1;
    }
    execv("/usr/bin/caddy", argv + 1);
    perror("OwnBot Caddy could not start");
    return 1;
}
