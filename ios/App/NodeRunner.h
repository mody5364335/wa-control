#import <Foundation/Foundation.h>

@interface NodeRunner : NSObject

/// Starts the Node.js runtime and blocks until it stops, so call it from a background thread.
/// Returns what node_start() returned: 0 when Node ran and stopped cleanly, anything else on
/// failure. Never throws.
+ (int)startEngineWithArguments:(NSArray<NSString *> *)arguments;

@end
