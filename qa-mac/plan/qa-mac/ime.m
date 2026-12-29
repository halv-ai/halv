// ime [id]: enables and selects an input source, then prints the current one. Without an id it only prints.
#import <Cocoa/Cocoa.h>
#import <Carbon/Carbon.h>
static NSString *now(void) { TISInputSourceRef s = TISCopyCurrentKeyboardInputSource(); NSString *n = (__bridge NSString *)TISGetInputSourceProperty(s, kTISPropertyInputSourceID); return n; }
int main(int n, char **a) { @autoreleasepool {
  [NSApplication sharedApplication];
  if (n > 1) {
    NSArray *all = CFBridgingRelease(TISCreateInputSourceList(NULL, true)); NSString *want = @(a[1]); BOOL found = NO;
    // An input mode works only when its input method is enabled too.
    for (int pass = 0; pass < 2; pass++) for (id x in all) {
      TISInputSourceRef s = (__bridge TISInputSourceRef)x; NSString *i = (__bridge NSString *)TISGetInputSourceProperty(s, kTISPropertyInputSourceID);
      BOOL mode = [i isEqual:want], parent = [want hasPrefix:[i stringByAppendingString:@"."]];
      if (pass ? mode : parent || mode) { OSStatus e = TISEnableInputSource(s), c = pass ? TISSelectInputSource(s) : 0; printf("%s enable %d select %d\n", i.UTF8String, (int)e, (int)c); if (mode) found = YES; }
    }
    if (!found) { for (id x in all) printf("  %s\n", ((__bridge NSString *)TISGetInputSourceProperty((__bridge TISInputSourceRef)x, kTISPropertyInputSourceID)).UTF8String); return 1; }
    [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:1.5]];
  }
  printf("now %s\n", now().UTF8String); return 0;
} }
