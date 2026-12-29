#include <pthread.h>
#include <spawn.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>
extern char **environ;
static void *loop(void *a) {
  char *argv[] = {"/bin/true", NULL};
  for (;;) { pid_t p; if (posix_spawn(&p, "/bin/true", NULL, NULL, argv, environ) == 0) waitpid(p, NULL, 0); }
}
int main(int c, char **v) {
  int n = atoi(v[1]); pthread_t t;
  if (n == 0) { write(1, "0\n", 2); loop(0); }
  for (int i = 0; i < n; i++) pthread_create(&t, 0, loop, 0);
  write(1, "0\n", 2);
  for (;;) pause();
}
