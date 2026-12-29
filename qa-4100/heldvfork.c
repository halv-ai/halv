// A second thread waits in a vfork for a child that has not called exec yet.
#define _GNU_SOURCE
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <sys/syscall.h>
#include <unistd.h>
static void *run(void *a) {
  if (syscall(SYS_clone, CLONE_VFORK | SIGCHLD, 0, 0, 0, 0) == 0) { write(1, "0\n", 2); sleep(60); _exit(0); }
  return 0;
}
int main() { pthread_t t; pthread_create(&t, 0, run, 0); for (;;) pause(); }
