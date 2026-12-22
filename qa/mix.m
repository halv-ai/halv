// Control for "You can't mix modern clients with legacy clients". Reads or requests the permission through
// UNUserNotificationCenter, or not, and posts one banner through NSUserNotificationCenter. MIX=legacy|read|late|request
#import <Cocoa/Cocoa.h>
#import <UserNotifications/UserNotifications.h>
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
static void post(NSString *mode) {
  NSUserNotification *u = [NSUserNotification new]; u.title = [@"QA mix " stringByAppendingString:mode]; u.informativeText = @"control";
  [NSUserNotificationCenter.defaultUserNotificationCenter deliverNotification:u]; NSLog(@"MIX %@ posted", mode);
}
int main(void) { @autoreleasepool {
  NSString *mode = NSProcessInfo.processInfo.environment[@"MIX"]; [NSApplication sharedApplication]; [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
  double wait = 30; // the mode "legacy" never touches UNUserNotificationCenter
  if ([mode isEqual:@"legacy"]) dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), dispatch_get_main_queue(), ^{ post(mode); });
  else {
    if ([mode isEqual:@"late"]) NSLog(@"MIX late legacy first: %lu delivered", (unsigned long)NSUserNotificationCenter.defaultUserNotificationCenter.deliveredNotifications.count);
    UNUserNotificationCenter *un = UNUserNotificationCenter.currentNotificationCenter;
    void (^then)(void) = ^{ [un getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *s) { NSLog(@"MIX %@ status=%ld style=%ld", mode, (long)s.authorizationStatus, (long)s.alertStyle); dispatch_async(dispatch_get_main_queue(), ^{ post(mode); }); }]; };
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), dispatch_get_main_queue(), ^{
      if ([mode isEqual:@"request"]) [un requestAuthorizationWithOptions:6 completionHandler:^(BOOL ok, NSError *e) { NSLog(@"MIX request granted=%d %@", ok, e); then(); }]; else then(); });
  }
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(wait * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{ NSLog(@"MIX %@ delivered=%lu", mode, (unsigned long)NSUserNotificationCenter.defaultUserNotificationCenter.deliveredNotifications.count); exit(0); });
  [NSApp run]; } }
