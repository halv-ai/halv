// Finds text on a screenshot with Vision. Used only to aim the pointer when the accessibility tree has no match.
//   ocr <png> <text> [exact]   prints "<x> <y> <text>" in points of the main display
#import <Cocoa/Cocoa.h>
#import <Vision/Vision.h>
int main(int n, char **a) { @autoreleasepool {
  if (n < 3) return 2;
  VNRecognizeTextRequest *q = [VNRecognizeTextRequest new]; q.recognitionLevel = VNRequestTextRecognitionLevelAccurate; q.usesLanguageCorrection = NO;
  VNImageRequestHandler *h = [[VNImageRequestHandler alloc] initWithURL:[NSURL fileURLWithPath:@(a[1])] options:@{}]; NSError *e = nil;
  if (![h performRequests:@[q] error:&e]) { fprintf(stderr, "ocr: %s\n", e.localizedDescription.UTF8String); return 3; }
  CGSize s = CGDisplayBounds(CGMainDisplayID()).size; NSString *want = @(a[2]);
  if (n > 4) s = CGSizeMake(atof(a[4]), n > 5 ? atof(a[5]) : 0);
  for (VNRecognizedTextObservation *o in q.results) {
    NSString *t = [o topCandidates:1].firstObject.string ?: @""; CGRect b = o.boundingBox;
    BOOL hit = n > 3 && !strcmp(a[3], "exact") ? [[t stringByTrimmingCharactersInSet:NSCharacterSet.alphanumericCharacterSet.invertedSet] isEqual:want] : [t containsString:want];
    if (hit) { printf("%.0f %.0f %s\n", CGRectGetMidX(b) * s.width, (1 - CGRectGetMidY(b)) * s.height, t.UTF8String); return 0; }
  }
  return 1;
} }
