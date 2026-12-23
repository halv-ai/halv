// Reads the accessibility tree of one process and sends real pointer and key events.
//   dump <pid> | press <pid> <role|*> <regex> | front <pid> | who | perms
//   move|click|dbl|mid <x> <y> | drag <x1> <y1> <x2> <y2> <hold ms> | text <string> | key <code> [cmd,shift,alt,ctrl]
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
  if ([c isEqual:@"drag"] && n > 6) {  // drag <x1> <y1> <x2> <y2> <hold ms>
    CGPoint s = CGPointMake(atof(a[2]), atof(a[3])), to = CGPointMake(atof(a[4]), atof(a[5])), from = at();
    for (int i = 1; i <= 12; i++) { mouse(kCGEventMouseMoved, CGPointMake(from.x + (s.x - from.x) * i / 12, from.y + (s.y - from.y) * i / 12), 0); usleep(10000); }
    usleep(500000); mouse(kCGEventLeftMouseDown, s, 1); usleep(150000);
    for (int i = 1; i <= 30; i++) { mouse(kCGEventLeftMouseDragged, CGPointMake(s.x + (to.x - s.x) * i / 30, s.y + (to.y - s.y) * i / 30), 1); usleep(20000); }
    usleep(atoi(a[6]) * 1000); mouse(kCGEventLeftMouseUp, to, 1); usleep(80000); return 0;
  }
  if ([c isEqual:@"wheel"] && n > 5) {  // wheel <x> <y> <lines> <times>
    mouse(kCGEventMouseMoved, CGPointMake(atof(a[2]), atof(a[3])), 0); usleep(200000);
    for (int i = 0; i < atoi(a[5]); i++) { CGEventRef e = CGEventCreateScrollWheelEvent(NULL, kCGScrollEventUnitLine, 1, atoi(a[4])); CGEventPost(kCGHIDEventTap, e); CFRelease(e); usleep(40000); }
    return 0;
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
  if (n < 3) return 2;
  pid_t pid = atoi(a[2]); AXUIElementRef app = AXUIElementCreateApplication(pid); AXUIElementSetMessagingTimeout(app, 5.0);
  if ([c isEqual:@"front"]) {
    [[NSRunningApplication runningApplicationWithProcessIdentifier:pid] activateWithOptions:NSApplicationActivateAllWindows];
    AXUIElementSetAttributeValue(app, kAXFrontmostAttribute, kCFBooleanTrue); return 0;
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
