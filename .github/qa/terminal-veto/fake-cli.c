#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
    const char *name = strrchr(argv[0], '/');
    name = name ? name + 1 : argv[0];
    if (strcmp(name, "claude") && strcmp(name, "codex")) return 42;
    if (!isatty(STDIN_FILENO)) {
        for (int i = 1; i < argc; i++) {
            if (!strcmp(argv[i], "--version")) {
                puts(!strcmp(name, "claude") ? "2.1.97 (Claude Code)" : "codex-cli 0.174.0");
                return 0;
            }
        }
        return 42;
    }
    bool context = false;
    for (int i = 1; i < argc; i++) {
        if (strstr(argv[i], "QA370-CONTEXT-MUST-NOT-SEND")) context = true;
    }
    FILE *events = fopen("pty-events.txt", "a");
    if (!events) return 43;
    fprintf(events, "launch %s %d %d\n", name, getpid(), context);
    fflush(events);
    printf("QA370-HISTORY: %s synthetic transcript\n", name);
    fflush(stdout);
    char input[512];
    while (fgets(input, sizeof input, stdin)) {
        input[strcspn(input, "\r\n")] = '\0';
        fprintf(events, "input %s %d %s\n", name, getpid(), input);
        fflush(events);
        printf("QA370-ACK:%s\n", input);
        fflush(stdout);
    }
    fclose(events);
    return 0;
}
