// stopclick <pid> <offset ms> [watch ms]: one real pointer click on Send, then one real pointer click on Stop.
// With "queue" as the 4th argument: the first click is on Stop, and the second one <offset ms> after the head of the queue left the screen.
// The offset counts from the first accessibility read that shows "Stop response". All times are wall-clock ms.
#import <Cocoa/Cocoa.h>
#import <ApplicationServices/ApplicationServices.h>
#include <sys/time.h>
static double now(void) { struct timeval t; gettimeofday(&t, NULL); return t.tv_sec * 1000.0 + t.tv_usec / 1000.0; }
static void until(double t) { double d; while ((d = t - now()) > 0) usleep(d > 3 ? (useconds_t)((d - 2) * 1000) : 100); }
static id get(AXUIElementRef e, CFStringRef a, AXError *err) { CFTypeRef v = NULL; AXError x = AXUIElementCopyAttributeValue(e, a, &v); if (err) *err = x; return x ? nil : CFBridgingRelease(v); }
static NSString *name(AXUIElementRef e, AXError *err) {
  id t = get(e, kAXTitleAttribute, err); if (err && *err) return nil;
  if ([t isKindOfClass:NSString.class] && [t length]) return t;
  id d = get(e, kAXDescriptionAttribute, err); return [d isKindOfClass:NSString.class] ? d : @"";
}
static BOOL enabled(AXUIElementRef e) { id v = get(e, kAXEnabledAttribute, NULL); return !v || [v boolValue]; }
static CGRect frame(AXUIElementRef e) {
  CGPoint p = {0, 0}; CGSize s = {0, 0}; id a = get(e, kAXPositionAttribute, NULL), b = get(e, kAXSizeAttribute, NULL);
  if (a) AXValueGetValue((__bridge AXValueRef)a, kAXValueTypeCGPoint, &p); if (b) AXValueGetValue((__bridge AXValueRef)b, kAXValueTypeCGSize, &s); return (CGRect){p, s};
}
static AXUIElementRef app; static int nodes;
static id walk(AXUIElementRef e, NSString *want, int d) {
  if (d > 70 || ++nodes > 6000) return nil;
  if ([get(e, kAXRoleAttribute, NULL) isEqual:@"AXButton"] && [name(e, NULL) isEqual:want]) return (__bridge id)e;
  for (id k in (NSArray *)get(e, kAXChildrenAttribute, NULL) ?: @[]) { id r = walk((__bridge AXUIElementRef)k, want, d + 1); if (r) return r; }
  return nil;
}
static id hit(CGPoint p) {
  AXUIElementRef e = NULL; if (AXUIElementCopyElementAtPosition(app, p.x, p.y, &e) || !e) return nil; id x = CFBridgingRelease(e);
  for (int i = 0; i < 6 && x; i++) { if ([get((__bridge AXUIElementRef)x, kAXRoleAttribute, NULL) isEqual:@"AXButton"]) return x; x = get((__bridge AXUIElementRef)x, kAXParentAttribute, NULL); }
  return nil;
}
static void ev(CGEventType t, CGPoint p) { CGEventRef e = CGEventCreateMouseEvent(NULL, t, p, kCGMouseButtonLeft); if (t != kCGEventMouseMoved) CGEventSetIntegerValueField(e, kCGMouseEventClickState, 1); CGEventPost(kCGHIDEventTap, e); CFRelease(e); }
int main(int n, char **a) { @autoreleasepool {
  if (n < 3) return 2;
  app = AXUIElementCreateApplication(atoi(a[1])); AXUIElementSetMessagingTimeout(app, 3.0); double offset = atof(a[2]), watch = n > 3 ? atof(a[3]) : 3000; BOOL queue = n > 4; NSString *first = queue ? @"Stop response" : @"Send message";
  id row = nil; if (queue) { for (id w in (NSArray *)get(app, kAXWindowsAttribute, NULL) ?: @[]) if ((row = walk((__bridge AXUIElementRef)w, @"Remove queued message", 0))) break; if (!row) { puts("{\"error\":\"no queued message\"}"); return 3; } nodes = 0; }
  id b = nil; for (id w in (NSArray *)get(app, kAXWindowsAttribute, NULL) ?: @[]) if ((b = walk((__bridge AXUIElementRef)w, first, 0))) break;
  if (!b || !enabled((__bridge AXUIElementRef)b)) { puts("{\"error\":\"no enabled button for the first click\"}"); return 3; }
  CGRect r = frame((__bridge AXUIElementRef)b); CGPoint p = CGPointMake(CGRectGetMaxX(r) - 18, CGRectGetMidY(r));
  CGPoint from = CGPointMake(p.x - 60, p.y - 90); for (int i = 0; i <= 12; i++) { ev(kCGEventMouseMoved, CGPointMake(from.x + (p.x - from.x) * i / 12, from.y + (p.y - from.y) * i / 12)); usleep(10000); } usleep(350000);
  NSMutableDictionary *o = [@{@"offset": @(offset), @"x": @(p.x), @"y": @(p.y)} mutableCopy]; NSMutableArray *line = [NSMutableArray new];
  ev(kCGEventLeftMouseDown, p); usleep(12000); ev(kCGEventLeftMouseUp, p); double sent = now(); o[@"send"] = @(sent);
  double before = sent, seen = 0, worst = 0; int polls = 0; BOOL viaHit = NO;
  while (now() - sent < 5000) {
    double t = now(); AXError err = 0;
    if (row) { get((__bridge AXUIElementRef)row, kAXRoleAttribute, &err); if (!err && frame((__bridge AXUIElementRef)row).size.height > 0) { before = t; usleep(1500); continue; } row = nil; err = 0; o[@"dequeued"] = @(now()); }
    NSString *s = name((__bridge AXUIElementRef)b, &err);
    if (err) { id h = hit(p); viaHit = YES; if (h) { b = h; s = name((__bridge AXUIElementRef)b, NULL); } }
    double e = now(); polls++; worst = MAX(worst, e - t);
    if (s && ![line.lastObject[1] isEqual:s]) [line addObject:@[@(round(e - sent)), s]];
    if ([s isEqual:@"Stop response"]) { seen = e; break; }
    before = t; usleep(1500);
  }
  o[@"polls"] = @(polls); o[@"slowest_poll"] = @(worst); o[@"via_hit_test"] = @(viaHit); o[@"not_yet"] = @(before);
  if (!seen) { o[@"error"] = @"Stop was not seen"; }
  else {
    o[@"seen"] = @(seen); if (offset > 10) until(seen + offset - 8);
    ev(kCGEventLeftMouseDown, p); usleep(offset > 10 ? 8000 : 5000); ev(kCGEventLeftMouseUp, p); double c = now(); o[@"stop"] = @(c);
    NSString *last = nil; int lastOn = -1; CGRect f = CGRectZero;
    while (now() - c < watch) {
      AXError err = 0; NSString *s = name((__bridge AXUIElementRef)b, &err); if (err) { id h = hit(p); if (h) b = h; usleep(8000); continue; }
      int on = enabled((__bridge AXUIElementRef)b); double e = now();
      if (CGRectIsEmpty(f)) { f = frame((__bridge AXUIElementRef)b); o[@"pointer_in_button"] = @(CGRectContainsPoint(f, p)); }
      if (![s isEqual:last] || on != lastOn) { [line addObject:@[@(round(e - sent)), s ?: @"", on ? @"enabled" : @"disabled"]]; last = s; lastOn = on; }
      usleep(8000);
    }
  }
  o[@"labels"] = line; puts([[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:o options:NSJSONWritingSortedKeys error:nil] encoding:NSUTF8StringEncoding].UTF8String);
  return seen ? 0 : 4;
} }
