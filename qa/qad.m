// Observer library for the unmodified package (DYLD_INSERT_LIBRARIES). It sets up the window and reads state.
// It never sends or fakes a notification click: every click under test is a pointer event from mouse.c.
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <UserNotifications/UserNotifications.h>
// Only UNUserNotificationCenter: the old API in this process would make macOS refuse the banners of Halv.
static WKWebView *findView(NSView *v) {
  if ([v isKindOfClass:WKWebView.class] && v.bounds.size.width > 600) return (WKWebView *)v;
  for (NSView *c in v.subviews) { WKWebView *w = findView(c); if (w) return w; }
  return nil;
}
static id nativeOp(NSString *op, NSWindow *win) {
  if ([op isEqual:@"state"]) return @{@"active": @(NSApp.active), @"hidden": @(NSApp.hidden), @"visible": @(win.visible), @"mini": @(win.miniaturized), @"key": @(win.keyWindow),
    @"frame": NSStringFromRect(win.frame), @"onScreen": @((win.occlusionState & NSWindowOcclusionStateVisible) != 0)};
  if ([op isEqual:@"delivered"] || [op isEqual:@"cleanup"]) {
    UNUserNotificationCenter *nc = UNUserNotificationCenter.currentNotificationCenter;
    __block NSMutableArray *out = nil; dispatch_semaphore_t done = dispatch_semaphore_create(0);
    [nc getDeliveredNotificationsWithCompletionHandler:^(NSArray<UNNotification *> *list) {
      NSMutableArray *rows = [NSMutableArray new];
      for (UNNotification *n in [list sortedArrayUsingComparator:^(UNNotification *x, UNNotification *y) { return [x.date compare:y.date]; }])
        [rows addObject:@[n.request.content.title ?: @"", n.request.content.body ?: @"", @(n.date.timeIntervalSince1970)]];
      out = rows; dispatch_semaphore_signal(done);
    }];
    if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC))) return nil;
    if ([op isEqual:@"delivered"]) return out;
    [nc removeAllDeliveredNotifications]; return @(out.count);
  }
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
