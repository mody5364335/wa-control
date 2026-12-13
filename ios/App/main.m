#import <UIKit/UIKit.h>
#import "AppDelegate.h"

// Defined in AppDelegate.m.
extern void WAInstallCrashHandlers(void);
extern void WALog(NSString *format, ...);

int main(int argc, char * argv[]) {
    @autoreleasepool {
        WAInstallCrashHandlers();
        // If this line is the last one in the log, dyld resolved every framework and the app died
        // inside UIApplicationMain (launch screen or first frame). If the log is empty, it died
        // before this ran, which points at loading the binary or an embedded framework.
        WALog(@"main() reached — the binary loaded and every linked framework resolved");
        return UIApplicationMain(argc, argv, nil, NSStringFromClass([AppDelegate class]));
    }
}
