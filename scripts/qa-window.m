#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
static WKWebView *findView(NSView *v) {
 if ([v isKindOfClass:WKWebView.class] && v.bounds.size.width>600) return (WKWebView*)v;
 for (NSView *c in v.subviews) { WKWebView *w=findView(c); if(w)return w; } return nil;
}
static NSEventModifierFlags qaMods=0;
static void key(NSWindow *w, NSString *s, unsigned short code, BOOL down, BOOL repeat) {
 NSEvent *e=[NSEvent keyEventWithType:down?NSEventTypeKeyDown:NSEventTypeKeyUp location:NSZeroPoint modifierFlags:qaMods timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:w.windowNumber context:nil characters:s charactersIgnoringModifiers:s isARepeat:repeat keyCode:code];
 [w sendEvent:e];
}
void startQAWindow(void) {
 NSString *dir=NSProcessInfo.processInfo.environment[@"HALV_QA_DIR"];
 if(!dir || ![dir hasPrefix:@"/Volumes/SSD/qa-halv-2090/"])return;
 NSString *req=[dir stringByAppendingPathComponent:@"request.json"];
 dispatch_async(dispatch_get_main_queue(), ^{
 [NSTimer scheduledTimerWithTimeInterval:0.10 repeats:YES block:^(NSTimer *t){
 if(![NSFileManager.defaultManager fileExistsAtPath:req])return;
 WKWebView *web=nil; for(NSWindow *w in NSApp.windows){ web=findView(w.contentView); if(web)break; } if(!web)return;
 NSData *d=[NSData dataWithContentsOfFile:req]; if(!d)return;
 NSDictionary *job=[NSJSONSerialization JSONObjectWithData:d options:0 error:nil]; if(!job)return;
 [NSFileManager.defaultManager removeItemAtPath:req error:nil];
 NSString *name=[job[@"id"] lastPathComponent]; NSString *base=[dir stringByAppendingPathComponent:name];
 void (^finish)(id,NSError*)=^(id result,NSError *err){NSDictionary *res=@{@"error":err?err.description:@"",@"result":result?:NSNull.null}; NSData *data=[NSJSONSerialization dataWithJSONObject:res options:0 error:nil];[data writeToFile:[base stringByAppendingString:@".json"] atomically:YES];};
 if(job[@"snapshot"]){ [web takeSnapshotWithConfiguration:nil completionHandler:^(NSImage *img,NSError *e){ if(!img){finish(nil,e);return;} NSBitmapImageRep *rep=[NSBitmapImageRep imageRepWithData:img.TIFFRepresentation]; NSData *png=[rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}]; BOOL ok=[png writeToFile:[base stringByAppendingString:@".png"] atomically:YES];finish(@(ok),e); }];return; }
 if(job[@"size"]){ NSWindow *win=web.window; NSArray *sz=job[@"size"]; [win setContentSize:NSMakeSize([sz[0] doubleValue],[sz[1] doubleValue])]; dispatch_after(dispatch_time(DISPATCH_TIME_NOW,700*NSEC_PER_MSEC),dispatch_get_main_queue(),^{ finish(@{@"content":NSStringFromSize(win.contentView.frame.size),@"web":NSStringFromSize(web.bounds.size),@"occlusionVisible":@((win.occlusionState&NSWindowOcclusionStateVisible)!=0),@"visible":@(win.isVisible)},nil); }); return; }
 if(job[@"key"]){ NSString *k=job[@"key"]; NSString *s=@"\r"; int c=36; qaMods=0; if([k hasPrefix:@"Shift+"]){qaMods=NSEventModifierFlagShift; k=[k substringFromIndex:6];} if([k isEqual:@"Escape"]){s=@"\033";c=53;} else if([k isEqual:@"Backspace"]){s=@"\177";c=51;} else if([k isEqual:@"Space"]){s=@" ";c=49;} else if([k isEqual:@"Tab"]){s=@"\t";c=48;} else if([k isEqual:@"F6"]){unichar f=NSF6FunctionKey; s=[NSString stringWithCharacters:&f length:1]; c=97; qaMods|=NSEventModifierFlagFunction;} NSWindow *win=web.window; int n=MIN(30,[job[@"repeat"] intValue]); key(win,s,c,YES,NO); for(int i=0;i<n;i++){dispatch_after(dispatch_time(DISPATCH_TIME_NOW,(500+33*i)*NSEC_PER_MSEC),dispatch_get_main_queue(),^{key(win,s,c,YES,YES);});} dispatch_after(dispatch_time(DISPATCH_TIME_NOW,(500+33*n)*NSEC_PER_MSEC),dispatch_get_main_queue(),^{key(win,s,c,NO,NO);finish(@(n),nil);});return; }
 [web callAsyncJavaScript:[@"const qa=window.__qa;\n" stringByAppendingString:job[@"js"]] arguments:@{} inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:finish];
 }]; });
}
