// Reads the accessibility tree of one process and sends real pointer and key events.
//   dump <pid> | press <pid> <role|*> <regex> | front <pid> | who | perms
//   move|click|dbl <x> <y> | text <string> | key <code> [cmd,shift,alt,ctrl]
#import <Cocoa/Cocoa.h>
#import <ApplicationServices/ApplicationServices.h>
static NSString *S(id v) { return [v isKindOfClass:NSString.class] ? v : [v isKindOfClass:NSNumber.class] ? [v stringValue] : @""; }
static NSArray *attrs;
static NSDictionary *read_(AXUIElementRef e, NSArray **kids) {
  CFArrayRef out = NULL; if (AXUIElementCopyMultipleAttributeValues(e, (__bridge CFArrayRef)attrs, 0, &out) != kAXErrorSuccess || !out) return nil;
  NSArray *v = CFBridgingRelease(out); CGPoint p = {0, 0}; CGSize s = {0, 0};
  id pv = v[6], sv = v[7];
  if (CFGetTypeID((__bridge CFTypeRef)pv) == AXValueGetTypeID()) AXValueGetValue((__bridge AXValueRef)pv, kAXValueTypeCGPoint, &p);
  if (CFGetTypeID((__bridge CFTypeRef)sv) == AXValueGetTypeID()) AXValueGetValue((__bridge AXValueRef)sv, kAXValueTypeCGSize, &s);
  *kids = [v[0] isKindOfClass:NSArray.class] ? v[0] : @[];
  NSString *val = S(v[5]); if (val.length > 2000) val = [val substringToIndex:2000];
  return @{@"role": S(v[1]), @"subrole": S(v[2]), @"title": S(v[3]), @"desc": S(v[4]), @"value": val, @"x": @(p.x), @"y": @(p.y), @"w": @(s.width), @"h": @(s.height),
    @"enabled": @(![v[8] isKindOfClass:NSNumber.class] || [v[8] boolValue]), @"focused": @([v[9] isKindOfClass:NSNumber.class] && [v[9] boolValue]),
    @"cls": [v[10] isKindOfClass:NSArray.class] ? [v[10] componentsJoinedByString:@" "] : @"", @"help": S(v[11])};
}
static CGPoint at(void) { CGEventRef e = CGEventCreate(NULL); CGPoint p = CGEventGetLocation(e); CFRelease(e); return p; }
static void mouse(CGEventType t, CGPoint p, int n) {
  CGEventRef e = CGEventCreateMouseEvent(NULL, t, p, kCGMouseButtonLeft); if (n) CGEventSetIntegerValueField(e, kCGMouseEventClickState, n);
  CGEventPost(kCGHIDEventTap, e); CFRelease(e);
}
static void key(CGKeyCode c, CGEventFlags f, NSString *u) {
  for (int d = 1; d >= 0; d--) {
    CGEventRef e = CGEventCreateKeyboardEvent(NULL, c, d); CGEventSetFlags(e, f);
    if (u) { UniChar b[8]; NSUInteger n = MIN(u.length, 8); [u getCharacters:b range:NSMakeRange(0, n)]; CGEventKeyboardSetUnicodeString(e, n, b); }
    CGEventPost(kCGHIDEventTap, e); CFRelease(e); usleep(u ? 6000 : 30000);
  }
}
int main(int n, char **a) { @autoreleasepool {
  NSString *c = n > 1 ? @(a[1]) : @"";
  attrs = @[@"AXChildren", @"AXRole", @"AXSubrole", @"AXTitle", @"AXDescription", @"AXValue", @"AXPosition", @"AXSize", @"AXEnabled", @"AXFocused", @"AXDOMClassList", @"AXHelp"];
  if ([c isEqual:@"perms"]) { printf("AXTrusted=%d post=%d screen=%d\n", AXIsProcessTrusted(), CGPreflightPostEventAccess(), CGPreflightScreenCaptureAccess()); return 0; }
  if ([c isEqual:@"who"]) { NSRunningApplication *f = NSWorkspace.sharedWorkspace.frontmostApplication; printf("%d %s\n", f.processIdentifier, f.localizedName.UTF8String ?: "?"); return 0; }
  if (([c isEqual:@"move"] || [c isEqual:@"click"] || [c isEqual:@"dbl"]) && n > 3) {
    CGPoint to = CGPointMake(atof(a[2]), atof(a[3])), from = at();
    for (int i = 1; i <= 12; i++) { mouse(kCGEventMouseMoved, CGPointMake(from.x + (to.x - from.x) * i / 12, from.y + (to.y - from.y) * i / 12), 0); usleep(10000); }
    int times = [c isEqual:@"click"] ? 1 : [c isEqual:@"dbl"] ? 2 : 0; if (times) usleep(200000);
    for (int i = 1; i <= times; i++) { mouse(kCGEventLeftMouseDown, to, i); usleep(50000); mouse(kCGEventLeftMouseUp, to, i); usleep(70000); }
    usleep(80000); return 0;
  }
  if ([c isEqual:@"mid"] && n > 3) {
    CGPoint to = CGPointMake(atof(a[2]), atof(a[3])); mouse(kCGEventMouseMoved, to, 0); usleep(200000);
    for (int i = 0; i < 2; i++) { CGEventRef e = CGEventCreateMouseEvent(NULL, i ? kCGEventOtherMouseUp : kCGEventOtherMouseDown, to, kCGMouseButtonCenter); CGEventPost(kCGHIDEventTap, e); CFRelease(e); usleep(60000); }
    return 0;
  }
  if ([c isEqual:@"text"] && n > 2) { NSString *t = @(a[2]); for (NSUInteger i = 0; i < t.length; i++) key(0, 0, [t substringWithRange:NSMakeRange(i, 1)]); usleep(80000); return 0; }
  if ([c isEqual:@"key"] && n > 2) {
    CGEventFlags f = 0; NSString *m = n > 3 ? @(a[3]) : @"";
    if ([m containsString:@"cmd"]) f |= kCGEventFlagMaskCommand; if ([m containsString:@"shift"]) f |= kCGEventFlagMaskShift;
    if ([m containsString:@"alt"]) f |= kCGEventFlagMaskAlternate; if ([m containsString:@"ctrl"]) f |= kCGEventFlagMaskControl;
    key((CGKeyCode)atoi(a[2]), f, nil); return 0;
  }
  if ([c isEqual:@"screen"]) { CGRect r = CGDisplayBounds(CGMainDisplayID()); printf("%g %g\n", r.size.width, r.size.height); return 0; }
  if ([c isEqual:@"chord"] && n > 3) {  // chord <mods> <code> [times]: the modifier keys go down, the key is pressed, the modifier keys go up
    NSString *m = @(a[2]); int times = n > 4 ? atoi(a[4]) : 1; CGEventFlags f = 0; CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
    struct { const char *name; CGKeyCode code; CGEventFlags flag; } k[4] = {{"ctrl", 59, kCGEventFlagMaskControl}, {"alt", 58, kCGEventFlagMaskAlternate}, {"shift", 56, kCGEventFlagMaskShift}, {"cmd", 55, kCGEventFlagMaskCommand}};
    for (int i = 0; i < 4; i++) if ([m containsString:@(k[i].name)]) { f |= k[i].flag; CGEventRef e = CGEventCreateKeyboardEvent(src, k[i].code, true); CGEventSetFlags(e, f); CGEventPost(kCGHIDEventTap, e); CFRelease(e); usleep(40000); }
    for (int i = 0; i < times; i++) { key((CGKeyCode)atoi(a[3]), f, nil); usleep(300000); }
    for (int i = 3; i >= 0; i--) if ([m containsString:@(k[i].name)]) { f &= ~k[i].flag; CGEventRef e = CGEventCreateKeyboardEvent(src, k[i].code, false); CGEventSetFlags(e, f); CGEventPost(kCGHIDEventTap, e); CFRelease(e); usleep(40000); }
    return 0;
  }
  if (n < 3) return 2;
  pid_t pid = atoi(a[2]); AXUIElementRef app = AXUIElementCreateApplication(pid); AXUIElementSetMessagingTimeout(app, 5.0);
  if ([c isEqual:@"front"]) {
    [[NSRunningApplication runningApplicationWithProcessIdentifier:pid] activateWithOptions:NSApplicationActivateAllWindows];
    AXUIElementSetAttributeValue(app, kAXFrontmostAttribute, kCFBooleanTrue); return 0;
  }
  if ([c isEqual:@"focus"]) {  // focus <pid>: the element with the keyboard focus and the web areas above it
    CFTypeRef fe = NULL; if (AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute, &fe) || !fe) { puts("{}"); return 0; }
    NSArray *k = nil; NSMutableDictionary *m = [read_((AXUIElementRef)fe, &k) mutableCopy]; if (!m) { puts("{}"); return 0; }
    int webs = 0; NSMutableArray *up = [NSMutableArray new]; id cur = CFBridgingRelease(fe);
    for (int i = 0; i < 60 && cur; i++) {
      NSArray *kk = nil; NSDictionary *r = read_((__bridge AXUIElementRef)cur, &kk); if (!r) break; if ([r[@"role"] isEqual:@"AXWebArea"]) webs++;
      [up addObject:[NSString stringWithFormat:@"%@|%@|%@", r[@"role"], [r[@"title"] length] ? r[@"title"] : r[@"desc"], r[@"cls"]]];
      CFTypeRef pa = NULL; if (AXUIElementCopyAttributeValue((__bridge AXUIElementRef)cur, kAXParentAttribute, &pa) || !pa) break; cur = CFBridgingRelease(pa);
    }
    m[@"webs"] = @(webs); m[@"up"] = up; puts([[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:m options:0 error:nil] encoding:NSUTF8StringEncoding].UTF8String); return 0;
  }
  if ([c isEqual:@"axfocus"] && n > 3) {  // axfocus <pid> <class>: gives the keyboard focus to the first element with this DOM class
    CFTypeRef ws = NULL; if (AXUIElementCopyAttributeValue(app, kAXWindowsAttribute, &ws)) return 3;
    NSMutableArray *aq = [NSMutableArray arrayWithArray:(NSArray *)CFBridgingRelease(ws)];
    for (int i = 0; i < 6000 && aq.count; i++) { id it = aq[0]; [aq removeObjectAtIndex:0]; NSArray *kk = nil; NSDictionary *r = read_((__bridge AXUIElementRef)it, &kk); if (!r) continue;
      if ([[r[@"cls"] componentsSeparatedByString:@" "] containsObject:@(a[3])]) { AXError pe = AXUIElementSetAttributeValue((__bridge AXUIElementRef)it, kAXFocusedAttribute, kCFBooleanTrue); printf("%s | %s | %d\n", [r[@"role"] UTF8String], [r[@"title"] UTF8String], pe); return pe ? 4 : 0; }
      [aq addObjectsFromArray:kk]; }
    fprintf(stderr, "not found\n"); return 1;
  }
  if ([c isEqual:@"menubar"] || [c isEqual:@"openmenu"] || [c isEqual:@"menupress"] || [c isEqual:@"menuframe"]) {
    // The first item of the menu bar is the Apple menu, the second is the app menu.
    CFTypeRef bar = NULL, tops = NULL, subs = NULL, items = NULL;
    if (AXUIElementCopyAttributeValue(app, kAXMenuBarAttribute, &bar)) return 3;
    if (AXUIElementCopyAttributeValue(bar, kAXChildrenAttribute, &tops) || CFArrayGetCount(tops) < 2) return 3;
    AXUIElementRef top = (AXUIElementRef)CFArrayGetValueAtIndex(tops, 1);
    if ([c isEqual:@"openmenu"]) { AXUIElementSetMessagingTimeout(top, 1.0); printf("%d\n", AXUIElementPerformAction(top, kAXPressAction)); return 0; }
    if (AXUIElementCopyAttributeValue(top, kAXChildrenAttribute, &subs) || !CFArrayGetCount(subs)) return 3;
    if (AXUIElementCopyAttributeValue((AXUIElementRef)CFArrayGetValueAtIndex(subs, 0), kAXChildrenAttribute, &items)) return 3;
    for (id x in (__bridge NSArray *)items) {
      AXUIElementRef e = (__bridge AXUIElementRef)x; CFTypeRef t = NULL, k = NULL, m = NULL;
      AXUIElementCopyAttributeValue(e, kAXTitleAttribute, &t); AXUIElementCopyAttributeValue(e, kAXMenuItemCmdCharAttribute, &k); AXUIElementCopyAttributeValue(e, kAXMenuItemCmdModifiersAttribute, &m);
      NSDictionary *r = @{@"title": S((__bridge id)t), @"char": S((__bridge id)k), @"mods": @([S((__bridge id)m) intValue])};
      if ([c isEqual:@"menubar"]) puts([[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:r options:0 error:nil] encoding:NSUTF8StringEncoding].UTF8String);
      else if ([c isEqual:@"menuframe"]) {
        if (n < 4 || ![r[@"title"] isEqual:@(a[3])]) continue;
        CFTypeRef pv = NULL, sv = NULL; CGPoint p = {0, 0}; CGSize s = {0, 0}; AXUIElementCopyAttributeValue(e, kAXPositionAttribute, &pv); AXUIElementCopyAttributeValue(e, kAXSizeAttribute, &sv);
        if (pv) AXValueGetValue(pv, kAXValueTypeCGPoint, &p); if (sv) AXValueGetValue(sv, kAXValueTypeCGSize, &s);
        printf("%g %g %g %g\n", p.x, p.y, s.width, s.height); return 0;
      }
      else if (n > 3 && [r[@"title"] isEqual:@(a[3])]) { printf("%d\n", AXUIElementPerformAction(e, kAXPressAction)); return 0; }
    }
    return [c isEqual:@"menubar"] ? 0 : 1;
  }
  BOOL press = [c isEqual:@"press"]; NSString *role = press && n > 4 ? @(a[3]) : nil;
  NSRegularExpression *re = press && n > 4 ? [NSRegularExpression regularExpressionWithPattern:@(a[4]) options:0 error:nil] : nil;
  CFTypeRef w = NULL; AXError err = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute, &w); if (err) { fprintf(stderr, "ax error %d\n", err); return 3; }
  NSMutableArray *q = [NSMutableArray new]; for (id x in (NSArray *)CFBridgingRelease(w)) [q addObject:@[x, @0]];
  // Depth first keeps the reading order for a dump; a press takes the first match, breadth first.
  int count = 0;
  while (q.count && count < 6000) {
    NSArray *it = q[0]; [q removeObjectAtIndex:0]; AXUIElementRef e = (__bridge AXUIElementRef)it[0]; NSArray *kids = nil; NSDictionary *r = read_(e, &kids); int d = [it[1] intValue];
    if (!r) continue; count++;
    if (press) {
      if (([role isEqual:@"*"] || [role isEqual:r[@"role"]]) && [r[@"enabled"] boolValue]) for (NSString *k in @[@"title", @"desc", @"value"])
        if ([r[k] length] && [re firstMatchInString:r[k] options:0 range:NSMakeRange(0, [r[k] length])]) { AXError pe = AXUIElementPerformAction(e, kAXPressAction); printf("%s | %s | %d\n", [r[@"role"] UTF8String], [r[k] UTF8String], pe); return pe == kAXErrorSuccess ? 0 : 4; }
    } else { NSMutableDictionary *m = [r mutableCopy]; m[@"d"] = @(d); puts([[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:m options:0 error:nil] encoding:NSUTF8StringEncoding].UTF8String); }
    if (d > 70) continue;
    NSMutableArray *next = [NSMutableArray new]; for (id k in kids) [next addObject:@[k, @(d + 1)]];
    if (press) [q addObjectsFromArray:next]; else [q insertObjects:next atIndexes:[NSIndexSet indexSetWithIndexesInRange:NSMakeRange(0, next.count)]];
  }
  if (press) { fprintf(stderr, "not found\n"); return 1; }
} return 0; }
