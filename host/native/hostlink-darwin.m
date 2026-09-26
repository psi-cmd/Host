#import <Foundation/Foundation.h>
#include <signal.h>

@interface HLWebSocketDelegate : NSObject <NSURLSessionWebSocketDelegate>
@property(nonatomic) dispatch_semaphore_t opened;
@property(nonatomic) BOOL didOpen;
@property(nonatomic, strong) NSError *openError;
@end

@implementation HLWebSocketDelegate

- (instancetype)init {
  self = [super init];
  if (self) _opened = dispatch_semaphore_create(0);
  return self;
}

- (void)URLSession:(NSURLSession *)session
    webSocketTask:(NSURLSessionWebSocketTask *)webSocketTask
    didOpenWithProtocol:(NSString *)protocol {
  self.didOpen = YES;
  dispatch_semaphore_signal(self.opened);
}

- (void)URLSession:(NSURLSession *)session
                  task:(NSURLSessionTask *)task
    didCompleteWithError:(NSError *)error {
  if (!self.didOpen) {
    self.openError = error;
    dispatch_semaphore_signal(self.opened);
  }
}

@end

@interface HLStream : NSObject
@property(nonatomic, copy) NSString *streamId;
@property(nonatomic, strong) NSTask *task;
@property(nonatomic, strong) NSFileHandle *input;
@property(nonatomic, strong) NSFileHandle *output;
@end

@implementation HLStream
@end

@interface HLFileWrite : NSObject
@property(nonatomic, copy) NSString *fileId;
@property(nonatomic, copy) NSString *path;
@property(nonatomic, copy) NSString *tempPath;
@property(nonatomic, strong) NSFileHandle *handle;
@end

@implementation HLFileWrite
@end

static BOOL sendBinary(NSURLSessionWebSocketTask *socket, NSData *data, NSError **outError) {
  @synchronized(socket) {
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block NSError *sendError = nil;
    NSURLSessionWebSocketMessage *message = [[NSURLSessionWebSocketMessage alloc] initWithData:data];
    [socket sendMessage:message completionHandler:^(NSError *error) {
      sendError = error;
      dispatch_semaphore_signal(done);
    }];
    dispatch_semaphore_wait(done, DISPATCH_TIME_FOREVER);
    if (sendError != nil) {
      if (outError != NULL) *outError = sendError;
      return NO;
    }
    return YES;
  }
}

static BOOL sendJSON(NSURLSessionWebSocketTask *socket, NSDictionary *value) {
  NSError *jsonError = nil;
  NSData *json = [NSJSONSerialization dataWithJSONObject:value options:0 error:&jsonError];
  if (json == nil) return NO;
  NSMutableData *wire = [json mutableCopy];
  const unsigned char newline = '\n';
  [wire appendBytes:&newline length:1];
  NSError *sendError = nil;
  return sendBinary(socket, wire, &sendError);
}

static void sendFileResult(NSURLSessionWebSocketTask *socket, NSString *fileId, NSInteger status, NSString *errorText) {
  NSMutableDictionary *message = [@{
    @"type": @"file.result",
    @"id": fileId ?: @"",
    @"status": @(status),
  } mutableCopy];
  if (errorText.length > 0) message[@"error"] = errorText;
  sendJSON(socket, message);
}

static void readFileAsync(NSString *fileId, NSString *path, NSURLSessionWebSocketTask *socket) {
  NSString *capturedId = [fileId copy];
  NSString *capturedPath = [path copy];
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    @autoreleasepool {
      NSFileHandle *handle = [NSFileHandle fileHandleForReadingAtPath:capturedPath];
      if (handle == nil) {
        sendFileResult(socket, capturedId, 44, @"file not found");
        return;
      }
      @try {
        while (1) {
          NSData *chunk = [handle readDataOfLength:65536];
          if (chunk.length == 0) break;
          sendJSON(socket, @{
            @"type": @"file.data",
            @"id": capturedId,
            @"data": [chunk base64EncodedStringWithOptions:0],
          });
        }
        [handle closeFile];
        sendFileResult(socket, capturedId, 0, nil);
      } @catch (NSException *exception) {
        @try { [handle closeFile]; } @catch (__unused NSException *closeException) {}
        sendFileResult(socket, capturedId, 1, exception.reason ?: @"file read failed");
      }
    }
  });
}

static HLFileWrite *openFileWrite(NSString *fileId, NSString *path, NSURLSessionWebSocketTask *socket) {
  NSFileManager *manager = [NSFileManager defaultManager];
  NSString *directory = [path stringByDeletingLastPathComponent];
  NSError *error = nil;
  if (directory.length > 0 && ![manager createDirectoryAtPath:directory withIntermediateDirectories:YES attributes:nil error:&error]) {
    sendFileResult(socket, fileId, 1, error.localizedDescription ?: @"failed to create directory");
    return nil;
  }
  NSString *tempPath = [path stringByAppendingFormat:@".hostlink.%d.%@", [NSProcessInfo processInfo].processIdentifier, fileId];
  [manager removeItemAtPath:tempPath error:nil];
  if (![manager createFileAtPath:tempPath contents:nil attributes:nil]) {
    sendFileResult(socket, fileId, 1, @"failed to create temporary file");
    return nil;
  }
  NSFileHandle *handle = [NSFileHandle fileHandleForWritingAtPath:tempPath];
  if (handle == nil) {
    [manager removeItemAtPath:tempPath error:nil];
    sendFileResult(socket, fileId, 1, @"failed to open temporary file");
    return nil;
  }
  HLFileWrite *state = [HLFileWrite new];
  state.fileId = fileId;
  state.path = path;
  state.tempPath = tempPath;
  state.handle = handle;
  return state;
}

static void abortFileWrite(HLFileWrite *state) {
  if (state == nil) return;
  @try { [state.handle closeFile]; } @catch (__unused NSException *exception) {}
  [[NSFileManager defaultManager] removeItemAtPath:state.tempPath error:nil];
}

static void commitFileWrite(HLFileWrite *state, NSURLSessionWebSocketTask *socket) {
  if (state == nil) return;
  @try { [state.handle synchronizeFile]; [state.handle closeFile]; }
  @catch (NSException *exception) {
    abortFileWrite(state);
    sendFileResult(socket, state.fileId, 1, exception.reason ?: @"file flush failed");
    return;
  }
  NSFileManager *manager = [NSFileManager defaultManager];
  NSError *error = nil;
  BOOL ok = NO;
  if ([manager fileExistsAtPath:state.path]) {
    NSURL *targetURL = [NSURL fileURLWithPath:state.path];
    NSURL *tempURL = [NSURL fileURLWithPath:state.tempPath];
    ok = [manager replaceItemAtURL:targetURL withItemAtURL:tempURL backupItemName:nil options:0 resultingItemURL:nil error:&error];
  } else {
    ok = [manager moveItemAtPath:state.tempPath toPath:state.path error:&error];
  }
  if (!ok) {
    [manager removeItemAtPath:state.tempPath error:nil];
    sendFileResult(socket, state.fileId, 1, error.localizedDescription ?: @"file commit failed");
    return;
  }
  sendFileResult(socket, state.fileId, 0, nil);
}

static NSData *receivePayload(NSURLSessionWebSocketTask *socket, NSError **outError) {
  dispatch_semaphore_t done = dispatch_semaphore_create(0);
  __block NSURLSessionWebSocketMessage *message = nil;
  __block NSError *receiveError = nil;
  [socket receiveMessageWithCompletionHandler:^(NSURLSessionWebSocketMessage *value, NSError *error) {
    message = value;
    receiveError = error;
    dispatch_semaphore_signal(done);
  }];
  dispatch_semaphore_wait(done, DISPATCH_TIME_FOREVER);
  if (receiveError != nil) {
    if (outError != NULL) *outError = receiveError;
    return nil;
  }
  if (message.type == NSURLSessionWebSocketMessageTypeData) return message.data;
  if (message.type == NSURLSessionWebSocketMessageTypeString) {
    return [message.string dataUsingEncoding:NSUTF8StringEncoding];
  }
  return [NSData data];
}

static void printError(NSString *prefix, NSError *error) {
  NSString *message = error.localizedDescription ?: @"unknown error";
  fprintf(stderr, "%s: %s\n", prefix.UTF8String, message.UTF8String);
}

static void stopStream(HLStream *stream) {
  if (stream == nil) return;
  @try { [stream.input closeFile]; } @catch (__unused NSException *exception) {}
  @try {
    if (stream.task.running) [stream.task terminate];
  } @catch (__unused NSException *exception) {}
}

static HLStream *openStream(
  NSString *streamId,
  NSURLSessionWebSocketTask *socket,
  NSMutableDictionary<NSString *, HLStream *> *streams
) {
  HLStream *stream = [HLStream new];
  stream.streamId = streamId;
  NSPipe *inputPipe = [NSPipe pipe];
  NSPipe *outputPipe = [NSPipe pipe];
  NSTask *task = [NSTask new];
  task.launchPath = @"/bin/sh";
  task.standardInput = inputPipe;
  task.standardOutput = outputPipe;
  task.standardError = outputPipe;
  stream.task = task;
  stream.input = inputPipe.fileHandleForWriting;
  stream.output = outputPipe.fileHandleForReading;

  __weak HLStream *weakStream = stream;
  stream.output.readabilityHandler = ^(NSFileHandle *handle) {
    NSData *chunk = handle.availableData;
    HLStream *current = weakStream;
    if (current == nil) return;
    if (chunk.length == 0) {
      handle.readabilityHandler = nil;
      return;
    }
    sendJSON(socket, @{
      @"type": @"stream.data",
      @"id": current.streamId,
      @"data": [chunk base64EncodedStringWithOptions:0],
    });
  };

  task.terminationHandler = ^(NSTask *finished) {
    HLStream *current = weakStream;
    if (current == nil) return;
    current.output.readabilityHandler = nil;
    @synchronized(streams) {
      if (streams[current.streamId] == current) [streams removeObjectForKey:current.streamId];
    }
    sendJSON(socket, @{
      @"type": @"stream.exit",
      @"id": current.streamId,
      @"status": @(finished.terminationStatus),
    });
  };

  @try {
    [task launch];
  } @catch (NSException *exception) {
    stream.output.readabilityHandler = nil;
    sendJSON(socket, @{
      @"type": @"stream.error",
      @"id": streamId,
      @"message": exception.reason ?: @"failed to launch /bin/sh",
    });
    return nil;
  }
  return stream;
}

static void handleMessage(
  NSDictionary *message,
  NSURLSessionWebSocketTask *socket,
  NSMutableDictionary<NSString *, HLStream *> *streams,
  NSMutableDictionary<NSString *, HLFileWrite *> *fileWrites
) {
  NSString *type = [message[@"type"] isKindOfClass:[NSString class]] ? message[@"type"] : @"";
  NSString *streamId = [message[@"id"] description] ?: @"";
  if (streamId.length == 0) return;

  if ([type isEqualToString:@"file.read"]) {
    NSString *path = [message[@"path"] isKindOfClass:[NSString class]] ? message[@"path"] : @"";
    readFileAsync(streamId, path, socket);
    return;
  }
  if ([type isEqualToString:@"file.write.open"]) {
    NSString *path = [message[@"path"] isKindOfClass:[NSString class]] ? message[@"path"] : @"";
    @synchronized(fileWrites) {
      HLFileWrite *previous = fileWrites[streamId];
      if (previous != nil) abortFileWrite(previous);
      HLFileWrite *state = openFileWrite(streamId, path, socket);
      if (state != nil) fileWrites[streamId] = state;
      else [fileWrites removeObjectForKey:streamId];
    }
    return;
  }
  if ([type isEqualToString:@"file.write.data"]) {
    HLFileWrite *state = nil;
    @synchronized(fileWrites) { state = fileWrites[streamId]; }
    if (state == nil) return;
    NSString *encoded = [message[@"data"] isKindOfClass:[NSString class]] ? message[@"data"] : @"";
    NSData *data = [[NSData alloc] initWithBase64EncodedString:encoded options:0];
    if (data == nil) {
      @synchronized(fileWrites) { [fileWrites removeObjectForKey:streamId]; }
      abortFileWrite(state);
      sendFileResult(socket, streamId, 1, @"invalid base64 file data");
      return;
    }
    @try { [state.handle writeData:data]; }
    @catch (NSException *exception) {
      @synchronized(fileWrites) { [fileWrites removeObjectForKey:streamId]; }
      abortFileWrite(state);
      sendFileResult(socket, streamId, 1, exception.reason ?: @"file write failed");
    }
    return;
  }
  if ([type isEqualToString:@"file.write.commit"]) {
    HLFileWrite *state = nil;
    @synchronized(fileWrites) {
      state = fileWrites[streamId];
      [fileWrites removeObjectForKey:streamId];
    }
    if (state == nil) {
      sendFileResult(socket, streamId, 1, @"file write is not open");
      return;
    }
    commitFileWrite(state, socket);
    return;
  }
  if ([type isEqualToString:@"file.remove"]) {
    NSString *path = [message[@"path"] isKindOfClass:[NSString class]] ? message[@"path"] : @"";
    NSFileManager *manager = [NSFileManager defaultManager];
    NSError *error = nil;
    if ([manager fileExistsAtPath:path] && ![manager removeItemAtPath:path error:&error]) {
      sendFileResult(socket, streamId, 1, error.localizedDescription ?: @"file remove failed");
    } else {
      sendFileResult(socket, streamId, 0, nil);
    }
    return;
  }

  if ([type isEqualToString:@"stream.open"]) {
    @synchronized(streams) {
      if (streams[streamId] != nil) return;
      HLStream *stream = openStream(streamId, socket, streams);
      if (stream != nil) streams[streamId] = stream;
    }
    return;
  }

  HLStream *stream = nil;
  @synchronized(streams) { stream = streams[streamId]; }
  if (stream == nil) return;

  if ([type isEqualToString:@"stream.end"]) {
    @synchronized(streams) { [streams removeObjectForKey:streamId]; }
    stopStream(stream);
    return;
  }

  if (![type isEqualToString:@"stream.data"]) return;
  NSString *encoded = [message[@"data"] isKindOfClass:[NSString class]] ? message[@"data"] : @"";
  NSData *data = [[NSData alloc] initWithBase64EncodedString:encoded options:0];
  if (data == nil) return;
  @try {
    [stream.input writeData:data];
  } @catch (NSException *exception) {
    sendJSON(socket, @{
      @"type": @"stream.error",
      @"id": streamId,
      @"message": exception.reason ?: @"failed to write shell stdin",
    });
    @synchronized(streams) { [streams removeObjectForKey:streamId]; }
    stopStream(stream);
  }
}

static void consumeMessages(
  NSMutableData *buffer,
  NSURLSessionWebSocketTask *socket,
  NSMutableDictionary<NSString *, HLStream *> *streams,
  NSMutableDictionary<NSString *, HLFileWrite *> *fileWrites
) {
  const unsigned char newline = '\n';
  NSData *needle = [NSData dataWithBytes:&newline length:1];
  while (buffer.length > 0) {
    NSRange range = [buffer rangeOfData:needle options:0 range:NSMakeRange(0, buffer.length)];
    if (range.location == NSNotFound) return;
    NSData *line = [buffer subdataWithRange:NSMakeRange(0, range.location)];
    NSData *tail = [buffer subdataWithRange:NSMakeRange(range.location + 1, buffer.length - range.location - 1)];
    [buffer setData:tail];
    if (line.length == 0) continue;
    NSError *jsonError = nil;
    id value = [NSJSONSerialization JSONObjectWithData:line options:0 error:&jsonError];
    if (![value isKindOfClass:[NSDictionary class]]) continue;
    handleMessage((NSDictionary *)value, socket, streams, fileWrites);
  }
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    signal(SIGPIPE, SIG_IGN);
    if (argc != 3) {
      fprintf(stderr, "usage: hostlink <ws-url> <profile-name>\n");
      return 2;
    }

    NSString *urlText = [NSString stringWithUTF8String:argv[1]];
    NSString *profile = [NSString stringWithUTF8String:argv[2]];
    NSURL *url = [NSURL URLWithString:urlText];
    if (url == nil || profile.length == 0) {
      fprintf(stderr, "hostlink: invalid URL or profile name\n");
      return 2;
    }

    NSURLSessionConfiguration *configuration = [NSURLSessionConfiguration ephemeralSessionConfiguration];
    configuration.timeoutIntervalForRequest = 30.0;
    HLWebSocketDelegate *delegate = [HLWebSocketDelegate new];
    NSOperationQueue *delegateQueue = [NSOperationQueue new];
    delegateQueue.maxConcurrentOperationCount = 1;
    NSURLSession *session = [NSURLSession sessionWithConfiguration:configuration
                                                         delegate:delegate
                                                    delegateQueue:delegateQueue];
    NSURLSessionWebSocketTask *socket = [session webSocketTaskWithURL:url];
    [socket resume];

    long openStatus = dispatch_semaphore_wait(
      delegate.opened,
      dispatch_time(DISPATCH_TIME_NOW, 30 * NSEC_PER_SEC)
    );
    if (openStatus != 0 || !delegate.didOpen) {
      if (delegate.openError != nil) printError(@"hostlink open", delegate.openError);
      else fprintf(stderr, "hostlink open: timed out waiting for WebSocket open\n");
      [socket cancelWithCloseCode:NSURLSessionWebSocketCloseCodeInternalServerError reason:nil];
      [session invalidateAndCancel];
      return 1;
    }

    NSString *hello = [NSString stringWithFormat:@"HOSTLINK/1 SHELL %@ sh files-v1\n", profile];
    NSError *error = nil;
    if (!sendBinary(socket, [hello dataUsingEncoding:NSUTF8StringEncoding], &error)) {
      printError(@"hostlink connect", error);
      [session invalidateAndCancel];
      return 1;
    }

    NSMutableDictionary<NSString *, HLStream *> *streams = [NSMutableDictionary dictionary];
    NSMutableDictionary<NSString *, HLFileWrite *> *fileWrites = [NSMutableDictionary dictionary];
    NSMutableData *messageBuffer = [NSMutableData data];
    int result = 0;
    while (1) {
      @autoreleasepool {
        NSError *receiveError = nil;
        NSData *payload = receivePayload(socket, &receiveError);
        if (payload == nil) {
          if (receiveError != nil) printError(@"hostlink receive", receiveError);
          break;
        }
        if (payload.length == 0) continue;
        [messageBuffer appendData:payload];
        consumeMessages(messageBuffer, socket, streams, fileWrites);
      }
    }

    NSArray<HLStream *> *remaining = nil;
    @synchronized(streams) {
      remaining = streams.allValues.copy;
      [streams removeAllObjects];
    }
    for (HLStream *stream in remaining) stopStream(stream);
    NSArray<HLFileWrite *> *remainingWrites = nil;
    @synchronized(fileWrites) {
      remainingWrites = fileWrites.allValues.copy;
      [fileWrites removeAllObjects];
    }
    for (HLFileWrite *state in remainingWrites) abortFileWrite(state);
    [socket cancelWithCloseCode:NSURLSessionWebSocketCloseCodeNormalClosure reason:nil];
    [session invalidateAndCancel];
    return result;
  }
}
