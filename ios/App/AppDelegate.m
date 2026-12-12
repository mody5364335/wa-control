#import "AppDelegate.h"
#import "NodeRunner.h"
#import "ViewController.h"

@implementation AppDelegate

- (void)startNode {
    // The bundled node project lives in the app's resources; Documents is where its data goes.
    NSString *script = [[NSBundle mainBundle] pathForResource:@"nodejs-project/main" ofType:@"js"];
    NSString *documents = [NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES) firstObject];
    setenv("WA_CONTROL_HOME", [documents UTF8String], 1);
    setenv("DATA_DIR", [[documents stringByAppendingPathComponent:@"data"] UTF8String], 1);
    setenv("HOST", "127.0.0.1", 1);
    setenv("PORT", "3000", 1);
    setenv("WA_LOG_LEVEL", "silent", 1);

    [NodeRunner startEngineWithArguments:@[ @"node", script ]];
}

- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)launchOptions {
    self.window = [[UIWindow alloc] initWithFrame:[[UIScreen mainScreen] bounds]];
    self.window.rootViewController = [[ViewController alloc] init];
    [self.window makeKeyAndVisible];

    // Node needs its own thread with a generous stack.
    NSThread *nodeThread = [[NSThread alloc] initWithTarget:self selector:@selector(startNode) object:nil];
    [nodeThread setStackSize:4 * 1024 * 1024];
    [nodeThread start];
    return YES;
}

@end
