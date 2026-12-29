// Private child of the Node Bridge. fd 0/1 carry unmodified terminal bytes;
// fd 3 carries four-byte big-endian (cols, rows) records and owns the lease.
// The interactive shell sees only its own controlling terminal, not fd 3.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pty.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/signalfd.h>
#include <sys/wait.h>
#include <unistd.h>

enum { CONTROL = 3, FAILURE = 125 };

static int dimension(const char *arg) {
    char *end;
    long n = strtol(arg, &end, 10);
    return !*end && n >= 2 && n <= 500 ? (int)n : 0;
}

static int nonblock(int fd) {
    int flags = fcntl(fd, F_GETFL);
    return flags < 0 ? -1 : fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

static int transient(void) {
    return errno == EINTR || errno == EAGAIN;
}

// Only one bounded chunk per direction. In particular, a pasted command must
// not block delivery of its own echo, a resize or an explicit close.
struct buffer {
    unsigned char data[16384];
    size_t start, end;
};

static int fill(int fd, struct buffer *b) {
    ssize_t n = read(fd, b->data, sizeof(b->data));
    if (n < 0 && transient()) return 0;
    if (n <= 0) return -1;
    b->start = 0;
    b->end = (size_t)n;
    return 0;
}

static int flush(int fd, struct buffer *b) {
    ssize_t n = write(fd, b->data + b->start, b->end - b->start);
    if (n < 0 && transient()) return 0;
    if (n <= 0) return -1;
    b->start += (size_t)n;
    if (b->start == b->end) b->start = b->end = 0;
    return 0;
}

static int relay(int master, int events, pid_t shell) {
    struct buffer input = {0}, output = {0};
    unsigned char size[4];
    size_t have = 0;
    size_t drained = 0;
    int exited = 0;
    if (nonblock(master) || nonblock(STDIN_FILENO) || nonblock(STDOUT_FILENO)) return -1;
    for (;;) {
        struct pollfd fds[] = {
            { CONTROL, POLLIN, 0 },
            { events, POLLIN, 0 },
            { input.end || exited ? -1 : STDIN_FILENO, POLLIN, 0 },
            { output.end ? STDOUT_FILENO : -1, POLLOUT, 0 },
            { output.end && (exited || !input.end) ? -1 : master,
              (output.end ? 0 : POLLIN) | (input.end && !exited ? POLLOUT : 0), 0 }
        };
        // Drain bytes already emitted by a departed shell. A background job
        // holding its slave fd open must not prevent delivery of the exit code.
        int ready = poll(fds, 5, exited && !output.end ? 0 : -1);
        if (ready < 0 && errno == EINTR) continue;
        if (ready < 0) return -1;
        if (!ready) return 0;
        if (fds[0].revents & (POLLHUP | POLLERR | POLLNVAL)) return -1;
        if (fds[0].revents & POLLIN) {
            ssize_t n = read(CONTROL, size + have, sizeof(size) - have);
            if (n < 0 && transient()) continue;
            if (n <= 0) return -1;
            have += (size_t)n;
            if (have == sizeof(size)) {
                struct winsize w = { .ws_col = size[0] * 256 + size[1], .ws_row = size[2] * 256 + size[3] };
                if (w.ws_col < 2 || w.ws_col > 500 || w.ws_row < 2 || w.ws_row > 500) return -1;
                if (!exited && ioctl(master, TIOCSWINSZ, &w) && errno != EIO) return -1;
                have = 0;
            }
        }
        if (fds[1].revents) {
            struct signalfd_siginfo info;
            if (read(events, &info, sizeof(info)) != sizeof(info)) return -1;
            if (info.ssi_signo != SIGCHLD) return -1;
            // SIGCHLD can coalesce with another child's notification.
            siginfo_t state = {0};
            if (!waitid(P_PID, shell, &state, WEXITED | WNOHANG | WNOWAIT) && state.si_pid == shell) exited = 1;
        }
        if (fds[2].revents && fill(STDIN_FILENO, &input)) return -1;
        if (fds[3].revents && flush(STDOUT_FILENO, &output)) return -1;
        if (!output.end && (fds[4].revents & (POLLIN | POLLHUP | POLLERR))) {
            if (exited && drained >= 256 * 1024) return 0; // noisy orphan still writing
            if (fill(master, &output)) return 0; // EIO or EOF after the last slave closes
            if (exited) drained += output.end;
        }
        if (!exited && (fds[4].revents & POLLOUT) && flush(master, &input)) return -1;
    }
}

// Bash may exit normally without hanging up background jobs. Android does not
// always expose /proc/self/task/.../children. Match only the session created
// by forkpty; other tabs and deliberately independent sessions are untouched.
static int signal_jobs(pid_t shell, int sig) {
    DIR *proc = opendir("/proc");
    if (!proc) return 0;
    int found = 0;
    struct dirent *ent;
    while ((ent = readdir(proc))) {
        char *end;
        long pid = strtol(ent->d_name, &end, 10);
        if (*end || pid <= 1 || pid > INT32_MAX || pid == shell) continue;
        if (getsid((pid_t)pid) == shell && kill((pid_t)pid, sig) == 0) found = 1;
    }
    closedir(proc);
    return found;
}

static int finish(int master, pid_t shell, int aborting) {
    // Job control gives a foreground command a different group from bash.
    // Only target groups belonging to this PTY's session, never the Bridge.
    pid_t fg = tcgetpgrp(master);
    if (aborting) {
        if (fg > 1 && fg != shell && getsid(fg) == shell) kill(-fg, SIGHUP);
        kill(shell, SIGHUP);
    }
    close(master);
    // Keep the shell PID reserved until the last session-scoped signal.
    int exited = 0;
    for (int i = 0; i < 40; i++) {
        siginfo_t info = {0};
        if (waitid(P_PID, shell, &info, WEXITED | WNOHANG | WNOWAIT) < 0 && errno != EINTR) return FAILURE;
        if (info.si_pid == shell) { exited = 1; break; }
        usleep(10000);
    }
    if (!exited) kill(shell, SIGKILL);
    if (signal_jobs(shell, SIGHUP)) {
        usleep(80000);
        signal_jobs(shell, SIGKILL);
    }
    if (aborting && fg > 1 && fg != shell && getsid(fg) == shell) kill(-fg, SIGKILL);
    int status;
    while (waitpid(shell, &status, 0) < 0) if (errno != EINTR) return FAILURE;
    // Reap adopted grandchildren without waiting on intentional daemons.
    for (int i = 0; i < 10; i++) {
        pid_t pid;
        do { pid = waitpid(-1, NULL, WNOHANG); } while (pid > 0);
        if (pid < 0) break;
        usleep(10000);
    }
    return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}

int main(int argc, char **argv) {
    int probe = argc == 2 && !strcmp(argv[1], "--probe");
    if (!probe && (argc != 4 || argv[1][0] != '/' || fcntl(CONTROL, F_GETFD) < 0)) return FAILURE;
    struct winsize w = { .ws_col = probe ? 80 : dimension(argv[2]), .ws_row = probe ? 24 : dimension(argv[3]) };
    if (!w.ws_col || !w.ws_row) return FAILURE;
    sigset_t mask, original;
    sigemptyset(&mask);
    sigaddset(&mask, SIGCHLD);
    sigaddset(&mask, SIGHUP);
    sigaddset(&mask, SIGTERM);
    if (sigprocmask(SIG_BLOCK, &mask, &original)) return FAILURE;
    int events = signalfd(-1, &mask, SFD_CLOEXEC);
    if (events < 0) return FAILURE;
    if (!probe) prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0);
    int master;
    pid_t shell = forkpty(&master, NULL, NULL, &w);
    if (shell < 0) return FAILURE;
    if (!shell) {
        close(events);
        if (!probe) close(CONTROL);
        sigprocmask(SIG_SETMASK, &original, NULL);
        if (probe) _exit(isatty(STDIN_FILENO) && tcgetpgrp(STDIN_FILENO) == getpgrp() ? 0 : FAILURE);
        execl(argv[1], argv[1], "-i", (char *)NULL);
        _exit(127);
    }
    if (probe) {
        int status;
        if (waitpid(shell, &status, 0) != shell || !WIFEXITED(status) || WEXITSTATUS(status)) return FAILURE;
        puts("codeaw-pty-v1");
        return 0;
    }
    signal(SIGPIPE, SIG_IGN);
    return finish(master, shell, relay(master, events, shell) != 0);
}
