// A second thread forks a large process while an older child exists.
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>
static void *run(void *a) {
  struct timespec s, e;
  usleep(20000);
  write(1, "0\n", 2);
  clock_gettime(CLOCK_MONOTONIC, &s);
  if (fork() == 0) { setsid(); for (;;) pause(); }
  clock_gettime(CLOCK_MONOTONIC, &e);
  if (getenv("QA_TIME")) { fprintf(stderr, "fork_ms %.1f\n", (e.tv_sec - s.tv_sec) * 1e3 + (e.tv_nsec - s.tv_nsec) / 1e6); }
  return 0;
}
int main(int c, char **v) {
  size_t n = (size_t)atol(v[1]) << 20;
  if (fork() == 0) for (;;) pause();
  char *m = mmap(0, n, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  madvise(m, n, MADV_NOHUGEPAGE);
  memset(m, 1, n);
  pthread_t t; pthread_create(&t, 0, run, 0);
  for (;;) pause();
}
