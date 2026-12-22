// Posts one legacy banner, like mac-notification-sys, and logs a real click.
#import <Cocoa/Cocoa.h>
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
@interface D : NSObject <NSApplicationDelegate, NSUserNotificationCenterDelegate> @end
@implementation D
- (void)applicationDidFinishLaunching:(NSNotification *)n {
  NSUserNotificationCenter.defaultUserNotificationCenter.delegate = self;
  for (int i = 0; i < 3; i++)
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (3 + i * 25) * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
      NSUserNotification *u = [NSUserNotification new];
      u.title = [NSString stringWithFormat:@"QA probe %d", i];
      u.informativeText = @"native click probe";
      [NSUserNotificationCenter.defaultUserNotificationCenter deliverNotification:u];
      NSLog(@"PROBE posted %d", i);
    });
}
- (void)userNotificationCenter:(NSUserNotificationCenter *)c didDeliverNotification:(NSUserNotification *)n {
  NSLog(@"PROBE delivered %@ presented=%d", n.title, n.presented);
}
- (void)userNotificationCenter:(NSUserNotificationCenter *)c didActivateNotification:(NSUserNotification *)n {
  NSLog(@"PROBE clicked %@ type=%ld", n.title, (long)n.activationType);
}
@end
int main(void) { @autoreleasepool {
  D *d = [D new]; NSApplication.sharedApplication.delegate = d;
  [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular]; [NSApp run]; } }
