#import <Foundation/Foundation.h>
#include <errno.h>
#include <signal.h>
#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

@interface HLWebSocketDelegate : NSObject <NSURLSessionWebSocketDelegate>
@property(nonatomic) dispatch_semaphore_t opened;
@property(nonatomic) BOOL didOpen;
@property(nonatomic, copy) NSString *protocol;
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
  self.protocol = protocol;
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
@property(nonatomic) pid_t pid;
@property(nonatomic) BOOL running;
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
@property(nonatomic) unsigned long long size;
@property(nonatomic) unsigned long long received;
@end

@implementation HLFileWrite
@end

static volatile sig_atomic_t gReplaced = 0;

static NSMutableSet<NSString *> *gCancelledReads;

static BOOL sendMessage(NSURLSessionWebSocketTask *socket, NSURLSessionWebSocketMessage *message, NSError **outError) {
  @synchronized(socket) {
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block NSError *sendError = nil;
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

/* One JSON-RPC message per text message. */
static BOOL sendJSON(NSURLSessionWebSocketTask *socket, NSDictionary *value) {
  NSData *json = [NSJSONSerialization dataWithJSONObject:value options:0 error:nil];
  if (json == nil) return NO;
  NSString *text = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
  return sendMessage(socket, [[NSURLSessionWebSocketMessage alloc] initWithString:text], NULL);
}

/* Bytes: kind (1 shell, 2 file), big-endian channel, payload. */
static BOOL sendBytes(NSURLSessionWebSocketTask *socket, uint8_t kind, NSString *channel, NSData *data) {
  uint32_t value = (uint32_t)channel.longLongValue;
  uint8_t header[5] = {kind, (uint8_t)(value >> 24), (uint8_t)(value >> 16), (uint8_t)(value >> 8), (uint8_t)value};
  NSMutableData *frame = [NSMutableData dataWithBytes:header length:5];
  [frame appendData:data];
  return sendMessage(socket, [[NSURLSessionWebSocketMessage alloc] initWithData:frame], NULL);
}

static void sendResult(NSURLSessionWebSocketTask *socket, NSString *requestId, NSDictionary *result) {
  sendJSON(socket, @{@"jsonrpc": @"2.0", @"id": @(requestId.longLongValue), @"result": result ?: @{}});
}

static void sendError(NSURLSessionWebSocketTask *socket, NSString *requestId, NSInteger code, NSString *message) {
  sendJSON(socket, @{
    @"jsonrpc": @"2.0",
    @"id": @(requestId.longLongValue),
    @"error": @{@"code": @(code), @"message": message ?: @"error"},
  });
}

/* status 0 = done, 44 = not found (error 2), anything else = I/O error 3. */
static void sendFileResult(NSURLSessionWebSocketTask *socket, NSString *fileId, NSInteger status, NSString *errorText) {
  if (status == 0) sendResult(socket, fileId, @{});
  else sendError(socket, fileId, status == 44 ? 2 : 3, errorText ?: @"file operation failed");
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
      unsigned long long size = 0;
      @try {
        while (1) {
          BOOL cancelled = NO;
          @synchronized(gCancelledReads) {
            cancelled = [gCancelledReads containsObject:capturedId];
            [gCancelledReads removeObject:capturedId];
          }
          if (cancelled) {
            [handle closeFile];
            sendError(socket, capturedId, -32800, @"cancelled");
            return;
          }
          NSData *chunk = [handle readDataOfLength:65536];
          if (chunk.length == 0) break;
          sendBytes(socket, 2, capturedId, chunk);
          size += chunk.length;
        }
        [handle closeFile];
        sendResult(socket, capturedId, @{@"size": @(size)});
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

static NSURLSessionWebSocketMessage *receiveMessage(NSURLSessionWebSocketTask *socket, NSError **outError) {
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
  return message;
}

static void printError(NSString *prefix, NSError *error) {
  NSString *message = error.localizedDescription ?: @"unknown error";
  fprintf(stderr, "%s: %s\n", prefix.UTF8String, message.UTF8String);
}

static void terminateProcessGroup(pid_t pid) {
  if (pid <= 0) return;
  if (kill(-pid, SIGTERM) != 0 && errno == ESRCH) return;
  dispatch_after(
      dispatch_time(DISPATCH_TIME_NOW, (int64_t)(500 * NSEC_PER_MSEC)),
      dispatch_get_global_queue(QOS_CLASS_UTILITY, 0),
      ^{
        if (kill(-pid, 0) == 0 || errno == EPERM) kill(-pid, SIGKILL);
      });
}

static NSInteger waitStatusCode(int status) {
  if (WIFEXITED(status)) return WEXITSTATUS(status);
  if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
  return 1;
}

static void stopStream(HLStream *stream) {
  if (stream == nil) return;
  @try { [stream.input closeFile]; } @catch (__unused NSException *exception) {}
  terminateProcessGroup(stream.pid);
}

static HLStream *openStream(
  NSString *streamId,
  NSURLSessionWebSocketTask *socket,
  NSMutableDictionary<NSString *, HLStream *> *streams
) {
  HLStream *stream = [HLStream new];
  stream.streamId = streamId;
  int inputFds[2] = {-1, -1};
  int outputFds[2] = {-1, -1};
  if (pipe(inputFds) != 0 || pipe(outputFds) != 0) {
    if (inputFds[0] >= 0) close(inputFds[0]);
    if (inputFds[1] >= 0) close(inputFds[1]);
    if (outputFds[0] >= 0) close(outputFds[0]);
    if (outputFds[1] >= 0) close(outputFds[1]);
    sendError(socket, streamId, 5, @"failed to create shell pipes");
    return nil;
  }

  posix_spawn_file_actions_t actions;
  posix_spawnattr_t attributes;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_adddup2(&actions, inputFds[0], STDIN_FILENO);
  posix_spawn_file_actions_adddup2(&actions, outputFds[1], STDOUT_FILENO);
  posix_spawn_file_actions_adddup2(&actions, outputFds[1], STDERR_FILENO);
  posix_spawn_file_actions_addclose(&actions, inputFds[1]);
  posix_spawn_file_actions_addclose(&actions, outputFds[0]);
  posix_spawn_file_actions_addclose(&actions, inputFds[0]);
  posix_spawn_file_actions_addclose(&actions, outputFds[1]);
  posix_spawnattr_init(&attributes);
  short flags = POSIX_SPAWN_SETPGROUP;
  posix_spawnattr_setflags(&attributes, flags);
  posix_spawnattr_setpgroup(&attributes, 0);
  char *argv[] = {(char *)"sh", NULL};
  pid_t pid = -1;
  int spawnStatus = posix_spawn(&pid, "/bin/sh", &actions, &attributes, argv, environ);
  posix_spawn_file_actions_destroy(&actions);
  posix_spawnattr_destroy(&attributes);

  if (spawnStatus != 0 || pid <= 0) {
    close(inputFds[0]); close(inputFds[1]);
    close(outputFds[0]); close(outputFds[1]);
    sendError(socket, streamId, 5, @"failed to spawn /bin/sh");
    return nil;
  }

  close(inputFds[0]);
  close(outputFds[1]);
  stream.pid = pid;
  stream.running = YES;
  stream.input = [[NSFileHandle alloc] initWithFileDescriptor:inputFds[1] closeOnDealloc:YES];
  stream.output = [[NSFileHandle alloc] initWithFileDescriptor:outputFds[0] closeOnDealloc:YES];

  /* Answer before the output reader starts, so no output precedes the result. */
  sendResult(socket, streamId, @{});
  HLStream *capturedStream = stream;
  dispatch_group_t outputDone = dispatch_group_create();
  dispatch_group_enter(outputDone);
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    @autoreleasepool {
      int outputFd = capturedStream.output.fileDescriptor;
      unsigned char buffer[4096];
      while (1) {
        ssize_t count = read(outputFd, buffer, sizeof(buffer));
        if (count > 0) {
          NSData *chunk = [NSData dataWithBytes:buffer length:(NSUInteger)count];
          sendBytes(socket, 1, capturedStream.streamId, chunk);
          continue;
        }
        if (count < 0 && errno == EINTR) continue;
        break;
      }
      @try { [capturedStream.output closeFile]; } @catch (__unused NSException *exception) {}
    }
    dispatch_group_leave(outputDone);
  });

  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    int status = 0;
    pid_t waited = -1;
    do { waited = waitpid(pid, &status, 0); } while (waited < 0 && errno == EINTR);
    capturedStream.running = NO;
    terminateProcessGroup(pid);
    dispatch_group_wait(
        outputDone,
        dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1200 * NSEC_PER_MSEC)));
    @synchronized(streams) {
      if (streams[capturedStream.streamId] == capturedStream) {
        [streams removeObjectForKey:capturedStream.streamId];
      }
    }
    sendJSON(socket, @{
      @"jsonrpc": @"2.0",
      @"method": @"shell.exit",
      @"params": @{
        @"channel": @(capturedStream.streamId.longLongValue),
        @"status": @(waited == pid ? waitStatusCode(status) : 1),
      },
    });
  });
  return stream;
}

/* Data past the declared size fails the write; data for a write that already
 * committed, failed or was cancelled is dropped. */
static void handleBinary(
  NSData *payload,
  NSURLSessionWebSocketTask *socket,
  NSMutableDictionary<NSString *, HLStream *> *streams,
  NSMutableDictionary<NSString *, HLFileWrite *> *fileWrites
) {
  if (payload.length < 5) return;
  const uint8_t *bytes = payload.bytes;
  uint32_t value = ((uint32_t)bytes[1] << 24) | ((uint32_t)bytes[2] << 16) | ((uint32_t)bytes[3] << 8) | bytes[4];
  NSString *channel = [NSString stringWithFormat:@"%u", value];
  NSData *data = [payload subdataWithRange:NSMakeRange(5, payload.length - 5)];

  if (bytes[0] == 2) {
    HLFileWrite *state = nil;
    BOOL overflow = NO;
    BOOL complete = NO;
    @synchronized(fileWrites) {
      state = fileWrites[channel];
      if (state == nil) return;
      if (state.received + data.length > state.size) {
        overflow = YES;
      } else {
        state.received += data.length;
        complete = state.received == state.size;
      }
      if (overflow || complete) [fileWrites removeObjectForKey:channel];
    }
    if (overflow) {
      abortFileWrite(state);
      sendError(socket, channel, 6, @"file write received more bytes than declared");
      return;
    }
    @try { [state.handle writeData:data]; }
    @catch (NSException *exception) {
      @synchronized(fileWrites) { [fileWrites removeObjectForKey:channel]; }
      abortFileWrite(state);
      sendFileResult(socket, channel, 1, exception.reason ?: @"file write failed");
      return;
    }
    if (complete) commitFileWrite(state, socket);
    return;
  }
  if (bytes[0] != 1) return;

  HLStream *stream = nil;
  @synchronized(streams) { stream = streams[channel]; }
  if (stream == nil) return;
  @try {
    [stream.input writeData:data];
  } @catch (__unused NSException *exception) {
    /* The shell is gone or closed its stdin; its shell.exit follows. */
    @synchronized(streams) { [streams removeObjectForKey:channel]; }
    stopStream(stream);
  }
}

static void handleMessage(
  NSDictionary *message,
  NSURLSessionWebSocketTask *socket,
  NSMutableDictionary<NSString *, HLStream *> *streams,
  NSMutableDictionary<NSString *, HLFileWrite *> *fileWrites
) {
  NSString *method = [message[@"method"] isKindOfClass:[NSString class]] ? message[@"method"] : nil;
  NSNumber *idNumber = [message[@"id"] isKindOfClass:[NSNumber class]] ? message[@"id"] : nil;
  NSString *requestId = idNumber.stringValue;
  NSDictionary *params = [message[@"params"] isKindOfClass:[NSDictionary class]] ? message[@"params"] : @{};
  NSString *path = [params[@"path"] isKindOfClass:[NSString class]] ? params[@"path"] : @"";

  if (method == nil) {
    /* A response: only the hello (id 1) is answered to us. */
    if (idNumber.longLongValue == 1 && [message[@"error"] isKindOfClass:[NSDictionary class]]) {
      NSString *reason = [message[@"error"][@"message"] description] ?: @"refused";
      fprintf(stderr, "HostLink refused this profile: %s\n", reason.UTF8String);
      gReplaced = 1;
    } else if (idNumber.longLongValue == 1 && [message[@"result"] isKindOfClass:[NSDictionary class]]) {
      /* An approved pairing returns a device key; connect.sh keeps it in a
       * temporary file so the next connection skips pairing. */
      NSString *deviceKey = [message[@"result"][@"deviceKey"] isKindOfClass:[NSString class]] ? message[@"result"][@"deviceKey"] : nil;
      const char *keyFile = getenv("HOSTLINK_DEVICE_KEY_FILE");
      if (deviceKey.length && keyFile && *keyFile) {
        [deviceKey writeToFile:[NSString stringWithUTF8String:keyFile] atomically:YES encoding:NSASCIIStringEncoding error:nil];
      }
      fprintf(stderr, "HostLink connected\n");
    }
    return;
  }
  if ([method isEqualToString:@"hostlink.pairing"]) {
    NSString *code = [params[@"code"] description] ?: @"";
    long minutes = lround([params[@"expiresInSec"] doubleValue] / 60.0);
    fprintf(stderr, "HostLink pairing code: %s\nApprove it on the Host machine within %ld minutes: npm run host:approve -- %s\n",
            code.UTF8String, minutes, code.UTF8String);
    return;
  }
  if ([method isEqualToString:@"hostlink.replaced"]) {
    gReplaced = 1;
    return;
  }
  if ([method isEqualToString:@"shell.close"]) {
    NSString *channel = [params[@"channel"] description] ?: @"";
    HLStream *stream = nil;
    @synchronized(streams) {
      stream = streams[channel];
      [streams removeObjectForKey:channel];
    }
    stopStream(stream);
    return;
  }
  if ([method isEqualToString:@"$/cancelRequest"]) {
    NSString *target = [params[@"id"] description] ?: @"";
    HLFileWrite *state = nil;
    @synchronized(fileWrites) {
      state = fileWrites[target];
      [fileWrites removeObjectForKey:target];
    }
    if (state != nil) {
      abortFileWrite(state);
      sendError(socket, target, -32800, @"cancelled");
    } else {
      @synchronized(gCancelledReads) { [gCancelledReads addObject:target]; }
    }
    return;
  }
  if (requestId == nil) return;

  if ([method isEqualToString:@"shell.open"]) {
    @synchronized(streams) {
      if (streams[requestId] != nil) {
        sendError(socket, requestId, 5, @"shell channel is already open");
        return;
      }
      HLStream *stream = openStream(requestId, socket, streams);
      if (stream != nil) streams[requestId] = stream;
    }
    return;
  }
  if ([method isEqualToString:@"file.read"]) {
    readFileAsync(requestId, path, socket);
    return;
  }
  if ([method isEqualToString:@"file.write"]) {
    unsigned long long size = [params[@"size"] isKindOfClass:[NSNumber class]] ? [params[@"size"] unsignedLongLongValue] : 0;
    HLFileWrite *state = openFileWrite(requestId, path, socket);
    if (state == nil) return;
    state.size = size;
    if (size == 0) {
      commitFileWrite(state, socket);
      return;
    }
    @synchronized(fileWrites) { fileWrites[requestId] = state; }
    return;
  }
  if ([method isEqualToString:@"file.remove"]) {
    NSFileManager *manager = [NSFileManager defaultManager];
    NSError *error = nil;
    if ([manager fileExistsAtPath:path] && ![manager removeItemAtPath:path error:&error]) {
      sendFileResult(socket, requestId, 1, error.localizedDescription ?: @"file remove failed");
    } else {
      sendFileResult(socket, requestId, 0, nil);
    }
    return;
  }
  sendError(socket, requestId, -32601, @"unsupported method");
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
    gCancelledReads = [NSMutableSet set];
    NSURLSessionWebSocketTask *socket = [session webSocketTaskWithURL:url protocols:@[@"hostlink.v2"]];
    socket.maximumMessageSize = 8 * 1024 * 1024;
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
    if (![delegate.protocol isEqualToString:@"hostlink.v2"]) {
      fprintf(stderr, "hostlink open: server did not accept hostlink.v2\n");
      [socket cancelWithCloseCode:NSURLSessionWebSocketCloseCodeProtocolError reason:nil];
      [session invalidateAndCancel];
      return 1;
    }

    /* HostLink authentication, set up by connect.sh: the Host's password when
     * it requires one, and the device key of an earlier approved pairing. */
    NSMutableDictionary *helloParams = [@{
      @"profile": profile,
      @"kind": @"shell",
      @"shell": @"sh",
      @"client": @{@"name": @"hostlink-darwin", @"version": @"3"},
    } mutableCopy];
    const char *password = getenv("HOSTLINK_PASSWORD");
    if (password && *password) helloParams[@"password"] = [NSString stringWithUTF8String:password];
    const char *keyFile = getenv("HOSTLINK_DEVICE_KEY_FILE");
    if (keyFile && *keyFile) {
      NSString *deviceKey = [NSString stringWithContentsOfFile:[NSString stringWithUTF8String:keyFile] encoding:NSASCIIStringEncoding error:nil];
      deviceKey = [deviceKey stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
      if (deviceKey.length) helloParams[@"deviceKey"] = deviceKey;
    }
    if (!sendJSON(socket, @{
          @"jsonrpc": @"2.0",
          @"id": @1,
          @"method": @"hostlink.hello",
          @"params": helloParams,
        })) {
      fprintf(stderr, "hostlink connect: failed to send hello\n");
      [session invalidateAndCancel];
      return 1;
    }

    NSMutableDictionary<NSString *, HLStream *> *streams = [NSMutableDictionary dictionary];
    NSMutableDictionary<NSString *, HLFileWrite *> *fileWrites = [NSMutableDictionary dictionary];
    int result = 0;
    while (1) {
      @autoreleasepool {
        NSError *receiveError = nil;
        NSURLSessionWebSocketMessage *message = receiveMessage(socket, &receiveError);
        if (message == nil) {
          if (receiveError != nil) printError(@"hostlink receive", receiveError);
          break;
        }
        if (message.type == NSURLSessionWebSocketMessageTypeData) {
          handleBinary(message.data, socket, streams, fileWrites);
        } else {
          NSData *text = [message.string dataUsingEncoding:NSUTF8StringEncoding];
          id value = text ? [NSJSONSerialization JSONObjectWithData:text options:0 error:nil] : nil;
          if ([value isKindOfClass:[NSDictionary class]]) handleMessage(value, socket, streams, fileWrites);
        }
        if (gReplaced) {
          result = 75;
          break;
        }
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
