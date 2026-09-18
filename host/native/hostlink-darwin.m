#import <Foundation/Foundation.h>
#include <errno.h>
#include <signal.h>
#include <string.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

static BOOL sendBinary(NSURLSessionWebSocketTask *socket, NSData *data, NSError **outError) {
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

static BOOL writeAll(int fd, const void *buffer, size_t length) {
  const unsigned char *cursor = buffer;
  while (length > 0) {
    ssize_t written = write(fd, cursor, length);
    if (written < 0 && errno == EINTR) continue;
    if (written <= 0) return NO;
    cursor += written;
    length -= (size_t)written;
  }
  return YES;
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
    NSURLSession *session = [NSURLSession sessionWithConfiguration:configuration];
    NSURLSessionWebSocketTask *socket = [session webSocketTaskWithURL:url];
    [socket resume];

    NSString *hello = [NSString stringWithFormat:@"HOSTLINK/1 CONNECT %@ sh\n", profile];
    NSError *error = nil;
    if (!sendBinary(socket, [hello dataUsingEncoding:NSUTF8StringEncoding], &error)) {
      printError(@"hostlink connect", error);
      [session invalidateAndCancel];
      return 1;
    }

    int toShell[2] = {-1, -1};
    int fromShell[2] = {-1, -1};
    if (pipe(toShell) != 0 || pipe(fromShell) != 0) {
      fprintf(stderr, "hostlink pipe: %s\n", strerror(errno));
      if (toShell[0] >= 0) close(toShell[0]);
      if (toShell[1] >= 0) close(toShell[1]);
      if (fromShell[0] >= 0) close(fromShell[0]);
      if (fromShell[1] >= 0) close(fromShell[1]);
      [socket cancelWithCloseCode:NSURLSessionWebSocketCloseCodeInternalServerError reason:nil];
      [session invalidateAndCancel];
      return 1;
    }

    pid_t shellPid = fork();
    if (shellPid < 0) {
      fprintf(stderr, "hostlink fork: %s\n", strerror(errno));
      close(toShell[0]); close(toShell[1]); close(fromShell[0]); close(fromShell[1]);
      [socket cancelWithCloseCode:NSURLSessionWebSocketCloseCodeInternalServerError reason:nil];
      [session invalidateAndCancel];
      return 1;
    }
    if (shellPid == 0) {
      dup2(toShell[0], STDIN_FILENO);
      dup2(fromShell[1], STDOUT_FILENO);
      dup2(fromShell[1], STDERR_FILENO);
      close(toShell[0]); close(toShell[1]); close(fromShell[0]); close(fromShell[1]);
      execl("/bin/sh", "sh", (char *)NULL);
      _exit(127);
    }

    close(toShell[0]);
    close(fromShell[1]);
    int fromShellRead = fromShell[0];

    dispatch_group_t sender = dispatch_group_create();
    dispatch_group_async(sender, dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
      @autoreleasepool {
        unsigned char buffer[4096];
        while (1) {
          ssize_t count = read(fromShellRead, buffer, sizeof(buffer));
          if (count < 0 && errno == EINTR) continue;
          if (count <= 0) break;
          NSData *chunk = [NSData dataWithBytes:buffer length:(NSUInteger)count];
          NSError *sendError = nil;
          if (!sendBinary(socket, chunk, &sendError)) break;
        }
        [socket cancelWithCloseCode:NSURLSessionWebSocketCloseCodeGoingAway reason:nil];
      }
    });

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
        if (!writeAll(toShell[1], payload.bytes, payload.length)) {
          result = 1;
          break;
        }
      }
    }

    close(toShell[1]);
    kill(shellPid, SIGTERM);
    int shellStatus = 0;
    while (waitpid(shellPid, &shellStatus, 0) < 0 && errno == EINTR) {}
    close(fromShell[0]);
    [socket cancelWithCloseCode:NSURLSessionWebSocketCloseCodeNormalClosure reason:nil];
    [session invalidateAndCancel];
    dispatch_group_wait(sender, dispatch_time(DISPATCH_TIME_NOW, 1000 * NSEC_PER_MSEC));
    return result;
  }
}
