#import "NodeRunner.h"
#include <NodeMobile/NodeMobile.h>
#include <string.h>
#include <stdlib.h>

@implementation NodeRunner

+ (int)startEngineWithArguments:(NSArray<NSString *> *)arguments {
    // Node's libuv wants every argument in one contiguous block of memory, and argv must be
    // NULL-terminated: node_start passes the array straight to node::Start.
    NSUInteger count = arguments.count;
    size_t bufferSize = 1;
    for (NSString *arg in arguments) bufferSize += strlen(arg.UTF8String ?: "") + 1;

    char *buffer = (char *)calloc(bufferSize, sizeof(char));
    char **argv = (char **)calloc(count + 1, sizeof(char *));
    if (buffer == NULL || argv == NULL) {
        free(buffer);
        free(argv);
        return -1;
    }

    char *cursor = buffer;
    NSUInteger argc = 0;
    for (NSString *arg in arguments) {
        const char *value = arg.UTF8String ?: "";
        size_t length = strlen(value);
        memcpy(cursor, value, length);
        argv[argc++] = cursor;
        cursor += length + 1;
    }
    argv[argc] = NULL;

    // Both allocations are deliberately kept: Node holds on to argv for the life of the process.
    return node_start((int)argc, argv);
}

@end
