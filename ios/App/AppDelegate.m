#import "AppDelegate.h"
#import "NodeRunner.h"
#import "ViewController.h"
#include <stdarg.h>
#include <stdio.h>
#include <signal.h>
#include <unistd.h>
#include <fcntl.h>
#include <string.h>
#include <execinfo.h>

/// Posted when the Node thread stops (or never starts). ViewController listens so it can show
/// the log instead of spinning on a port that will never open.
NSString *const WANodeExitedNotification = @"WANodeExitedNotification";

NSString *WALogDirectory(void) {
    NSString *documents = [NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES) firstObject];
    NSString *logs = [documents stringByAppendingPathComponent:@"logs"];
    [[NSFileManager defaultManager] createDirectoryAtPath:logs withIntermediateDirectories:YES attributes:nil error:NULL];
    return logs;
}

NSString *WALogFilePath(void) {
    return [WALogDirectory() stringByAppendingPathComponent:@"wa-control.log"];
}

/// Appends one timestamped line to Documents/logs/wa-control.log and to the device console.
/// Every failure path in this app goes through here, so a build that breaks says why on screen
/// and leaves a file the phone can hand back.
void WALog(NSString *format, ...) {
    va_list args;
    va_start(args, format);
    NSString *message = [[NSString alloc] initWithFormat:format arguments:args];
    va_end(args);

    NSLog(@"[wa-control] %@", message);

    NSString *line = [NSString stringWithFormat:@"[%@] %@\n", [NSDate date], message];
    NSData *data = [line dataUsingEncoding:NSUTF8StringEncoding];
    NSString *path = WALogFilePath();
    NSFileManager *manager = [NSFileManager defaultManager];

    @try {
        if (![manager fileExistsAtPath:path]) {
            [data writeToFile:path atomically:YES];
            return;
        }
        NSFileHandle *handle = [NSFileHandle fileHandleForWritingAtPath:path];
        [handle seekToEndOfFile];
        [handle writeData:data];
        [handle closeFile];
    } @catch (NSException *exception) {
        NSLog(@"[wa-control] could not write the log: %@", exception.reason);
    }
}

/* ------------------------------------------------------- fatal signal capture */

// A SIGABRT from inside Node (a V8 CHECK failure, an assertion, an abort()) or a SIGSEGV takes
// the whole process down and no @try/@catch can see it. This keeps a file descriptor open and
// writes a marker from the signal handler, so the next log says where the process died instead
// of ending in silence.
static int gSignalLogFD = -1;

static void WASignalHandler(int sig) {
    const char *name = "signal";
    switch (sig) {
        case SIGABRT: name = "SIGABRT"; break;
        case SIGSEGV: name = "SIGSEGV"; break;
        case SIGBUS:  name = "SIGBUS"; break;
        case SIGILL:  name = "SIGILL"; break;
        case SIGFPE:  name = "SIGFPE"; break;
        case SIGTRAP: name = "SIGTRAP"; break;
        default: break;
    }
    char line[192];
    int written = snprintf(line, sizeof line, "\n*** FATAL SIGNAL %s (%d) — the app is dying here ***\n", name, sig);
    if (written > 0 && gSignalLogFD >= 0) {
        write(gSignalLogFD, line, (size_t)written);
    }

    void *frames[64];
    int count = backtrace(frames, 64);
    backtrace_symbols_fd(frames, count, gSignalLogFD >= 0 ? gSignalLogFD : STDERR_FILENO);

    signal(sig, SIG_DFL);
    raise(sig);
}

static void WAHandleUncaughtException(NSException *exception) {
    WALog(@"UNCAUGHT EXCEPTION %@: %@", exception.name, exception.reason);
    WALog(@"%@", [[exception callStackSymbols] componentsJoinedByString:@"\n"]);
}

/// Called from main() before UIKit starts, so a death inside UIApplicationMain still leaves a
/// trace in the file.
void WAInstallCrashHandlers(void) {
    gSignalLogFD = open(WALogFilePath().fileSystemRepresentation, O_WRONLY | O_APPEND | O_CREAT, 0644);
    NSSetUncaughtExceptionHandler(&WAHandleUncaughtException);
    int handled[] = { SIGABRT, SIGSEGV, SIGBUS, SIGILL, SIGFPE, SIGTRAP };
    for (size_t i = 0; i < sizeof(handled) / sizeof(handled[0]); i++) {
        signal(handled[i], WASignalHandler);
    }
}

/* ------------------------------------------------------------------ lifecycle */

@implementation AppDelegate

// LSSupportsOpeningDocumentsInPlace is set in Info.plist so his backups are reachable in Files.
// UIKit requires the delegate to implement this method when that key is present: without it, the
// scene lifecycle throws NSInternalInconsistencyException and the app dies with SIGABRT on the
// first document interaction. Nothing needs opening here, so it answers NO and stays up.
- (BOOL)application:(UIApplication *)app openURL:(NSURL *)url options:(NSDictionary<UIApplicationOpenURLOptionsKey, id> *)options {
    return NO;
}


// The portable database engine holds its writes in memory until they are flushed, so a suspension
// that ends in a termination loses the last messages. Backgrounding asks the server to flush, in a
// background task, because the few milliseconds it needs are only granted inside one.
- (void)applicationDidEnterBackground:(UIApplication *)application {
    WALog(@"entering background");
    __block UIBackgroundTaskIdentifier task = UIBackgroundTaskInvalid;
    task = [application beginBackgroundTaskWithName:@"flush-database" expirationHandler:^{
        if (task != UIBackgroundTaskInvalid) {
            [application endBackgroundTask:task];
            task = UIBackgroundTaskInvalid;
        }
    }];
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:@"http://127.0.0.1:3000/api/flush"]];
    request.HTTPMethod = @"POST";
    request.timeoutInterval = 5;
    NSURLSessionDataTask *flush = [[NSURLSession sharedSession] dataTaskWithRequest:request
                                                                 completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        if (error) {
            WALog(@"flush on background failed: %@", error.localizedDescription);
        } else {
            WALog(@"flushed before suspension");
        }
        if (task != UIBackgroundTaskInvalid) {
            [application endBackgroundTask:task];
            task = UIBackgroundTaskInvalid;
        }
    }];
    [flush resume];
}

- (void)applicationWillResignActive:(UIApplication *)application {
    WALog(@"resigned active");
}

// Coming back is not the same session it left: the socket may have been dropped while the phone
// slept, so the page re-reads its state and the server's own heartbeat notices a dead connection.
- (void)applicationDidBecomeActive:(UIApplication *)application {
    WALog(@"became active");
}

- (void)applicationDidReceiveMemoryWarning:(UIApplication *)application {
    WALog(@"memory warning from the system");
}

- (void)startNode {
    NSBundle *bundle = [NSBundle mainBundle];
    NSString *script = [bundle pathForResource:@"nodejs-project/main" ofType:@"js"];

    WALog(@"bundle: %@", bundle.bundlePath);
    WALog(@"node entry: %@", script ?: @"(not found in the app bundle)");

    if (script == nil) {
        WALog(@"FATAL: nodejs-project/main.js is missing from the app bundle, so Node cannot start.");
        [[NSNotificationCenter defaultCenter] postNotificationName:WANodeExitedNotification
                                                            object:nil
                                                          userInfo:@{@"code": @(-404)}];
        return;
    }

    NSString *documents = [NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES) firstObject];
    setenv("WA_CONTROL_HOME", documents.UTF8String, 1);
    setenv("DATA_DIR", [documents stringByAppendingPathComponent:@"data"].UTF8String, 1);
    setenv("HOST", "127.0.0.1", 1);
    setenv("PORT", "3000", 1);
    // Node 18 has no node:sqlite, so the portable WebAssembly engine is the one that runs here.
    setenv("DB_ENGINE", "sqljs", 1);
    setenv("WA_LOG_LEVEL", "silent", 1);

    int code = -1;
    @try {
        WALog(@"starting node");
        code = [NodeRunner startEngineWithArguments:@[ @"node", script ]];
        WALog(@"node_start returned %d", code);
    } @catch (NSException *exception) {
        WALog(@"Node threw while starting: %@: %@", exception.name, exception.reason);
        WALog(@"%@", [[exception.callStackSymbols copy] componentsJoinedByString:@"\n"]);
    }

    [[NSNotificationCenter defaultCenter] postNotificationName:WANodeExitedNotification
                                                        object:nil
                                                      userInfo:@{@"code": @(code)}];
}

- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)launchOptions {
    // Node's own output (console.log, stack traces, V8 messages) goes to the same file.
    freopen(WALogFilePath().fileSystemRepresentation, "a", stderr);
    freopen(WALogFilePath().fileSystemRepresentation, "a", stdout);

    NSDictionary *info = [[NSBundle mainBundle] infoDictionary];
    WALog(@"--- launch: %@ %@ (%@), iOS %@ ---",
          info[@"CFBundleDisplayName"] ?: @"wa-control",
          info[@"CFBundleShortVersionString"] ?: @"?",
          info[@"CFBundleVersion"] ?: @"?",
          [[UIDevice currentDevice] systemVersion]);

    self.window = [[UIWindow alloc] initWithFrame:[[UIScreen mainScreen] bounds]];
    self.window.rootViewController = [[ViewController alloc] init];
    [self.window makeKeyAndVisible];
    WALog(@"window is up");

    // Node needs its own thread with a generous stack: V8 keeps a lot of state on it.
    NSThread *nodeThread = [[NSThread alloc] initWithBlock:^{
        [self startNode];
    }];
    [nodeThread setStackSize:8 * 1024 * 1024];
    [nodeThread setName:@"wa-control-node"];
    [nodeThread start];
    return YES;
}

@end
