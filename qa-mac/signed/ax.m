// Reads the accessibility tree directly, without System Events. It presses nothing, except for "allow".
//   nc | target <text> | exact <text> | front | allow
#import <Cocoa/Cocoa.h>
static NSMutableArray *rows;
static id attr(AXUIElementRef e, CFStringRef k) { CFTypeRef v = NULL; return AXUIElementCopyAttributeValue(e, k, &v) == kAXErrorSuccess ? CFBridgingRelease(v) : nil; }
static NSString *str(id v) { return [v isKindOfClass:NSString.class] ? v : @""; }
static BOOL allow(AXUIElementRef e, NSArray *acts) {
  for (NSString *a in acts) {
    CFStringRef d = NULL; AXUIElementCopyActionDescription(e, (__bridge CFStringRef)a, &d);
    NSString *t = [NSString stringWithFormat:@"%@ %@", a, d ? CFBridgingRelease(d) : @""];
    if ([t containsString:@"Allow"] && ![t containsString:@"Don"]) { printf("%s -> %d\n", t.UTF8String, AXUIElementPerformAction(e, (__bridge CFStringRef)a)); return YES; }
  }
  return NO;
}
static BOOL walk(AXUIElementRef e, NSString *path, int depth, BOOL press) {
  if (depth > 16 || rows.count > 600) return NO;
  int i = 0;
  for (id k in (NSArray *)attr(e, kAXChildrenAttribute) ?: @[]) {
    AXUIElementRef c = (__bridge AXUIElementRef)k; CGPoint p = {0, 0}; CGSize s = {0, 0}; CFArrayRef acts = NULL;
    id pv = attr(c, kAXPositionAttribute), sv = attr(c, kAXSizeAttribute);
    if (pv) AXValueGetValue((__bridge AXValueRef)pv, kAXValueTypeCGPoint, &p);
    if (sv) AXValueGetValue((__bridge AXValueRef)sv, kAXValueTypeCGSize, &s);
    AXUIElementCopyActionNames(c, &acts); NSArray *an = acts ? CFBridgingRelease(acts) : @[];
    if (press && allow(c, an)) return YES;
    NSString *kp = [NSString stringWithFormat:@"%@.%d", path, i++];
    [rows addObject:@{@"path": kp, @"role": str(attr(c, kAXRoleAttribute)), @"subrole": str(attr(c, kAXSubroleAttribute)), @"title": str(attr(c, kAXTitleAttribute)),
      @"desc": str(attr(c, kAXDescriptionAttribute)), @"value": str(attr(c, kAXValueAttribute)), @"pos": @[@(p.x), @(p.y)], @"size": @[@(s.width), @(s.height)], @"actions": an}];
    if (walk(c, kp, depth + 1, press)) return YES;
  }
  return NO;
}
static NSString *json(id o) { return [[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:o options:0 error:nil] encoding:NSUTF8StringEncoding]; }
int main(int n, char **a) { @autoreleasepool {
  NSString *cmd = n > 1 ? @(a[1]) : @"nc", *text = n > 2 ? @(a[2]) : @"";
  if ([cmd isEqual:@"front"]) { puts(NSWorkspace.sharedWorkspace.frontmostApplication.localizedName.UTF8String ?: "?"); return 0; }
  NSRunningApplication *app = [NSRunningApplication runningApplicationsWithBundleIdentifier:@"com.apple.notificationcenterui"].firstObject;
  if (!app) { fputs("no Notification Center process\n", stderr); return 2; }
  rows = [NSMutableArray new]; AXUIElementRef root = AXUIElementCreateApplication(app.processIdentifier);
  AXUIElementSetMessagingTimeout(root, 1.0);
  CFTypeRef probe = NULL; AXError err = AXUIElementCopyAttributeValue(root, kAXChildrenAttribute, &probe);
  if (err != kAXErrorSuccess) { fprintf(stderr, "accessibility error %d\n", err); return 3; }
  walk(root, @"p", 0, [cmd isEqual:@"allow"]);
  if ([cmd isEqual:@"allow"]) return 0;
  if ([cmd isEqual:@"nc"]) { for (id r in rows) puts(json(r).UTF8String); return 0; }
  NSDictionary *best = nil; BOOL bestBanner = NO; double bestArea = 0;
  for (NSDictionary *r in rows) {
    double w = [r[@"size"][0] doubleValue], h = [r[@"size"][1] doubleValue]; if (w <= 0 || h <= 0) continue;
    BOOL hit = NO;
    for (NSString *k in @[@"title", @"desc", @"value"]) hit |= [cmd isEqual:@"exact"] ? [r[k] isEqual:text] : [r[k] containsString:text];
    if (!hit) continue;
    BOOL banner = [r[@"subrole"] containsString:@"NotificationCenterBanner"] || [r[@"subrole"] containsString:@"NotificationCenterAlert"];
    if (!best || (banner && !bestBanner) || (banner == bestBanner && w * h < bestArea)) { best = r; bestBanner = banner; bestArea = w * h; }
  }
  if (!best) return 1;
  printf("%.0f %.0f %s\n", [best[@"pos"][0] doubleValue] + [best[@"size"][0] doubleValue] / 2, [best[@"pos"][1] doubleValue] + [best[@"size"][1] doubleValue] / 2, json(best).UTF8String);
} return 0; }
