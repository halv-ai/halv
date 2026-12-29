// Real pointer events at the HID level, and the permissions that they need.
//   mouse perms | where | move <x> <y> | click <x> <y> | cmd <key code>
#include <ApplicationServices/ApplicationServices.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static CGPoint where(void) { CGEventRef e = CGEventCreate(NULL); CGPoint p = CGEventGetLocation(e); CFRelease(e); return p; }
static void post(CGEventType t, CGPoint p) {
  CGEventRef e = CGEventCreateMouseEvent(NULL, t, p, kCGMouseButtonLeft);
  if (t != kCGEventMouseMoved) CGEventSetIntegerValueField(e, kCGMouseEventClickState, 1);
  CGEventPost(kCGHIDEventTap, e); CFRelease(e);
}
int main(int n, char **a) {
  if (n > 1 && !strcmp(a[1], "perms")) {
    printf("AXTrusted=%d post=%d screen=%d\n", AXIsProcessTrusted(), CGPreflightPostEventAccess(), CGPreflightScreenCaptureAccess());
    return 0;
  }
  if (n == 3 && !strcmp(a[1], "cmd")) {
    for (int down = 1; down >= 0; down--) {
      CGEventRef e = CGEventCreateKeyboardEvent(NULL, (CGKeyCode)atoi(a[2]), down);
      CGEventSetFlags(e, kCGEventFlagMaskCommand); CGEventPost(kCGHIDEventTap, e); CFRelease(e); usleep(80000);
    }
    return 0;
  }
  if (n == 4) {
    CGPoint to = CGPointMake(atof(a[2]), atof(a[3])), from = where();
    for (int i = 1; i <= 15; i++) {
      post(kCGEventMouseMoved, CGPointMake(from.x + (to.x - from.x) * i / 15, from.y + (to.y - from.y) * i / 15));
      usleep(12000);
    }
    if (!strcmp(a[1], "click")) { usleep(350000); post(kCGEventLeftMouseDown, to); usleep(80000); post(kCGEventLeftMouseUp, to); }
    usleep(100000);
  }
  CGPoint p = where(); printf("%s pointer=%.0f,%.0f\n", n > 1 ? a[1] : "where", p.x, p.y);
  return 0;
}
