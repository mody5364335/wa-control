#import "NodeRunner.h"
#include <NodeMobile/NodeMobile.h>
#include <string.h>
#include <stdlib.h>

@implementation NodeRunner

// Node's libuv wants every argument in one contiguous block of memory.
+ (void)startEngineWithArguments:(NSArray *)arguments {
    int bufferSize = 0;
    for (id arg in arguments) bufferSize += (int)strlen([arg UTF8String]) + 1;

    char *buffer = (char *)calloc(bufferSize, sizeof(char));
    char *argv[[arguments count]];
    char *cursor = buffer;
    int argc = 0;

    for (id arg in arguments) {
        const char *value = [arg UTF8String];
        strncpy(cursor, value, strlen(value));
        argv[argc++] = cursor;
        cursor += strlen(cursor) + 1;
    }

    node_start(argc, argv);
}

@end
