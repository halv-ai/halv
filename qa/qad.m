// Observer library for the unmodified package (DYLD_INSERT_LIBRARIES). It sets up the window and reads state.
// It never sends or fakes a notification click: every click under test is a pointer event from mouse.c.
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
static WKWebView *findView(NSView *v) {
  if ([v isKindOfClass:WKWebView.class] && v.bounds.size.width > 600) return (WKWebView *)v;
  for (NSView *c in v.subviews) { WKWebView *w = findView(c); if (w) return w; }
  return nil;
}
static id nativeOp(NSString *op, NSWindow *win) {
  NSUserNotificationCenter *nc = NSUserNotificationCenter.defaultUserNotificationCenter;
  if ([op isEqual:@"state"]) return @{@"active": @(NSApp.active), @"hidden": @(NSApp.hidden), @"visible": @(win.visible), @"mini": @(win.miniaturized), @"key": @(win.keyWindow),
    @"frame": NSStringFromRect(win.frame), @"onScreen": @((win.occlusionState & NSWindowOcclusionStateVisible) != 0)};
  if ([op isEqual:@"delivered"]) {
    NSMutableArray *out = [NSMutableArray new];
    for (NSUserNotification *n in nc.deliveredNotifications) [out addObject:@[n.title ?: @"", n.informativeText ?: @"", @(n.actualDeliveryDate.timeIntervalSince1970)]];
    return out;
  }
  if ([op isEqual:@"cleanup"]) { NSUInteger n = nc.deliveredNotifications.count; [nc removeAllDeliveredNotifications]; return @(n); }
  if ([op isEqual:@"minimize"]) { [win miniaturize:nil]; return @YES; }
  if ([op isEqual:@"hide"]) { [NSApp hide:nil]; return @YES; }
  if ([op isEqual:@"close"]) { [win performClose:nil]; return @YES; }
  return nil;
}
static void answer(NSString *base, id result, NSError *err) {
  NSDictionary *res = @{@"error": err ? err.description : @"", @"result": result ?: NSNull.null};
  NSData *data = [NSJSONSerialization isValidJSONObject:res] ? [NSJSONSerialization dataWithJSONObject:res options:0 error:nil] : [@"{\"error\":\"the result is not JSON\"}" dataUsingEncoding:NSUTF8StringEncoding];
  [data writeToFile:[base stringByAppendingString:@".json"] atomically:YES];
}
__attribute__((constructor)) static void startObserver(void) {
  if (![NSProcessInfo.processInfo.processName isEqual:@"halv"]) return;
  NSString *dir = NSProcessInfo.processInfo.environment[@"HALV_QA_DIR"];
  unsetenv("DYLD_INSERT_LIBRARIES");
  if (!dir) return;
  fprintf(stderr, "QA observer loaded in pid %d\n", getpid());
  NSString *req = [dir stringByAppendingPathComponent:@"request.json"];
  dispatch_async(dispatch_get_main_queue(), ^{
    NSTimer *timer = [NSTimer timerWithTimeInterval:0.1 repeats:YES block:^(NSTimer *t) {
      if (![NSFileManager.defaultManager fileExistsAtPath:req]) return;
      WKWebView *web = nil; for (NSWindow *w in NSApp.windows) { web = findView(w.contentView); if (web) break; }
      if (!web) return;
      NSData *d = [NSData dataWithContentsOfFile:req]; NSDictionary *job = d ? [NSJSONSerialization JSONObjectWithData:d options:0 error:nil] : nil;
      if (!job) return;
      [NSFileManager.defaultManager removeItemAtPath:req error:nil];
      NSString *base = [dir stringByAppendingPathComponent:[job[@"id"] lastPathComponent]];
      if (job[@"op"]) { answer(base, nativeOp(job[@"op"], web.window), nil); return; }
      [web callAsyncJavaScript:job[@"js"] arguments:@{} inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:^(id r, NSError *e) { answer(base, r, e); }];
    }];
    [NSRunLoop.mainRunLoop addTimer:timer forMode:NSRunLoopCommonModes];
  });
}
