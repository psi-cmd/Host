#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <winhttp.h>
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <wchar.h>

#ifndef WINHTTP_OPTION_UPGRADE_TO_WEB_SOCKET
#define WINHTTP_OPTION_UPGRADE_TO_WEB_SOCKET 114
typedef enum _WINHTTP_WEB_SOCKET_BUFFER_TYPE {
  WINHTTP_WEB_SOCKET_BINARY_MESSAGE_BUFFER_TYPE = 0,
  WINHTTP_WEB_SOCKET_BINARY_FRAGMENT_BUFFER_TYPE = 1,
  WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE = 2,
  WINHTTP_WEB_SOCKET_UTF8_FRAGMENT_BUFFER_TYPE = 3,
  WINHTTP_WEB_SOCKET_CLOSE_BUFFER_TYPE = 4
} WINHTTP_WEB_SOCKET_BUFFER_TYPE;
DWORD WINAPI WinHttpWebSocketSend(
  HINTERNET, WINHTTP_WEB_SOCKET_BUFFER_TYPE, PVOID, DWORD);
DWORD WINAPI WinHttpWebSocketReceive(
  HINTERNET, PVOID, DWORD, DWORD *, WINHTTP_WEB_SOCKET_BUFFER_TYPE *);
HINTERNET WINAPI WinHttpWebSocketCompleteUpgrade(HINTERNET, DWORD_PTR);
DWORD WINAPI WinHttpWebSocketClose(HINTERNET, USHORT, PVOID, DWORD);
#endif

#ifndef WINHTTP_WEB_SOCKET_SUCCESS_CLOSE_STATUS
#define WINHTTP_WEB_SOCKET_SUCCESS_CLOSE_STATUS 1000
#endif

#define HOSTLINK_MAX_PENDING (8u * 1024u * 1024u)
#define HOSTLINK_MAX_STDIN_BACKLOG (16u * 1024u * 1024u)

typedef struct HLConnection HLConnection;
typedef struct HLStream HLStream;
typedef struct HLFileWrite HLFileWrite;
typedef struct HLItem HLItem;

enum { HL_ITEM_DATA = 1, HL_ITEM_COMMIT = 2 };

/*
 * Inbound work for one logical operation. The WebSocket receive loop only
 * parses and enqueues; anything that can block (a shell's stdin pipe, the
 * local disk) is drained by that operation's own thread, so one slow stream
 * or file cannot stall the rest of the multiplexed connection.
 */
struct HLItem {
  HLItem *next;
  int kind;
  DWORD size;
  BYTE *data;
};

typedef struct HLQueue {
  CRITICAL_SECTION lock;
  CONDITION_VARIABLE ready;
  HLItem *head;
  HLItem *tail;
  size_t bytes;
  BOOL closed;
} HLQueue;

/* Linked into HLConnection.streams while live; its output thread reaps it. */
struct HLStream {
  char *id;
  PROCESS_INFORMATION process;
  HANDLE job;
  HANDLE stdin_write;
  HANDLE stdout_read;
  HANDLE output_thread;
  HANDLE input_thread;
  HANDLE exit_wait;
  HLQueue input;
  BOOL stopping;
  HLConnection *connection;
  HLStream *next;
};

/* Linked into HLConnection.writes until its worker commits or aborts. */
struct HLFileWrite {
  char *id;
  unsigned long long size;
  unsigned long long received;
  wchar_t *path;
  wchar_t *temp_path;
  HANDLE file;
  HLQueue items;
  HLConnection *connection;
  HLFileWrite *next;
};

typedef struct HLFileTask HLFileTask;

struct HLConnection {
  HLFileTask *reads;
  HINTERNET session;
  HINTERNET connect;
  HINTERNET websocket;
  CRITICAL_SECTION send_lock;
  CRITICAL_SECTION state_lock;
  HLStream *streams;
  HLFileWrite *writes;
  volatile LONG closing;
  volatile LONG replaced;
  volatile LONG workers;
};

/* HostLink authentication: the Host's password when it requires one
 * (HOSTLINK_PASSWORD, or typed at the prompt connect.cmd asks for), and the
 * device key of an approved pairing, kept for later connections. */
static char *g_password = NULL;
static char *g_device_key = NULL;

/* The shell each channel runs: cmd.exe (%ComSpec%) by default, or the POSIX
 * shell that HOSTLINK_SHELL names (connect.sh sets it to Git Bash's bash),
 * in which case the profile registers as `sh`. */
static wchar_t g_posix_shell[32768];
static BOOL g_use_posix_shell = FALSE;

static char *dup_text(const char *value) {
  size_t length = value ? strlen(value) : 0;
  char *copy = (char *)malloc(length + 1);
  if (!copy) return NULL;
  if (length) memcpy(copy, value, length);
  copy[length] = 0;
  return copy;
}

static char *wide_to_utf8(const wchar_t *text) {
  if (!text) return NULL;
  int needed = WideCharToMultiByte(CP_UTF8, 0, text, -1, NULL, 0, NULL, NULL);
  if (needed <= 0) return NULL;
  char *out = (char *)malloc((size_t)needed);
  if (!out) return NULL;
  if (!WideCharToMultiByte(CP_UTF8, 0, text, -1, out, needed, NULL, NULL)) {
    free(out);
    return NULL;
  }
  return out;
}

static wchar_t *utf8_to_wide(const char *text) {
  if (!text) return NULL;
  int needed = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text, -1, NULL, 0);
  if (needed <= 0) return NULL;
  wchar_t *out = (wchar_t *)calloc((size_t)needed, sizeof(wchar_t));
  if (!out) return NULL;
  if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text, -1, out, needed)) {
    free(out);
    return NULL;
  }
  return out;
}

static void print_win32_error(const char *label, DWORD error) {
  LPSTR message = NULL;
  /* WinHTTP errors (12xxx) live in winhttp.dll, not the system message table. */
  HMODULE source = (error >= 12000 && error <= 12999) ? GetModuleHandleW(L"winhttp.dll") : NULL;
  DWORD flags = FORMAT_MESSAGE_ALLOCATE_BUFFER |
                (source ? FORMAT_MESSAGE_FROM_HMODULE : FORMAT_MESSAGE_FROM_SYSTEM) |
                FORMAT_MESSAGE_IGNORE_INSERTS;
  if (FormatMessageA(flags, source, error, 0, (LPSTR)&message, 0, NULL) && message) {
    fprintf(stderr, "%s: error %lu: %s", label, (unsigned long)error, message);
    LocalFree(message);
  } else {
    fprintf(stderr, "%s: error %lu\n", label, (unsigned long)error);
  }
}

static int append_byte(char **buffer, size_t *length, size_t *capacity, unsigned char byte) {
  if (*length + 2 > *capacity) {
    size_t next = *capacity ? *capacity * 2 : 64;
    while (next < *length + 2) next *= 2;
    char *grown = (char *)realloc(*buffer, next);
    if (!grown) return 0;
    *buffer = grown;
    *capacity = next;
  }
  (*buffer)[(*length)++] = (char)byte;
  (*buffer)[*length] = 0;
  return 1;
}

static char *json_get_string(const char *json, const char *key) {
  size_t key_len = strlen(key);
  char *pattern = (char *)malloc(key_len + 3);
  if (!pattern) return NULL;
  pattern[0] = '"';
  memcpy(pattern + 1, key, key_len);
  pattern[key_len + 1] = '"';
  pattern[key_len + 2] = 0;

  const char *p = json;
  for (;;) {
    p = strstr(p, pattern);
    if (!p) {
      free(pattern);
      return NULL;
    }
    p += key_len + 2;
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
    if (*p != ':') continue;
    p++;
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
    if (*p != '"') continue;
    p++;
    break;
  }
  free(pattern);

  char *out = NULL;
  size_t length = 0, capacity = 0;
  while (*p && *p != '"') {
    if (*p != '\\') {
      if (!append_byte(&out, &length, &capacity, (unsigned char)*p++)) goto fail;
      continue;
    }
    p++;
    if (!*p) goto fail;
    switch (*p++) {
      case '"': if (!append_byte(&out, &length, &capacity, '"')) goto fail; break;
      case '\\': if (!append_byte(&out, &length, &capacity, '\\')) goto fail; break;
      case '/': if (!append_byte(&out, &length, &capacity, '/')) goto fail; break;
      case 'b': if (!append_byte(&out, &length, &capacity, '\b')) goto fail; break;
      case 'f': if (!append_byte(&out, &length, &capacity, '\f')) goto fail; break;
      case 'n': if (!append_byte(&out, &length, &capacity, '\n')) goto fail; break;
      case 'r': if (!append_byte(&out, &length, &capacity, '\r')) goto fail; break;
      case 't': if (!append_byte(&out, &length, &capacity, '\t')) goto fail; break;
      default: goto fail;
    }
  }
  if (*p != '"') goto fail;
  if (!out) out = (char *)calloc(1, 1);
  return out;

fail:
  free(out);
  return NULL;
}

static char *json_escape(const char *text) {
  size_t length = text ? strlen(text) : 0;
  char *out = (char *)malloc(length * 2 + 1);
  if (!out) return NULL;
  size_t j = 0;
  for (size_t i = 0; i < length; i++) {
    unsigned char c = (unsigned char)text[i];
    if (c == '"' || c == '\\') out[j++] = '\\';
    out[j++] = (char)c;
  }
  out[j] = 0;
  return out;
}

/* First `"key": <unsigned integer>` in the message. Host requests put the
 * top-level id before params, and notifications have no top-level id. */
static BOOL json_get_uint(const char *json, const char *key, unsigned long long *out) {
  char pattern[64];
  snprintf(pattern, sizeof(pattern), "\"%s\"", key);
  const char *p = json;
  while ((p = strstr(p, pattern)) != NULL) {
    p += strlen(pattern);
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
    if (*p != ':') continue;
    p++;
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
    if (*p < '0' || *p > '9') return FALSE;
    *out = strtoull(p, NULL, 10);
    return TRUE;
  }
  return FALSE;
}

static BOOL websocket_send(HLConnection *connection, const char *text) {
  if (!connection || !connection->websocket ||
      InterlockedCompareExchange(&connection->closing, 0, 0)) {
    return FALSE;
  }
  EnterCriticalSection(&connection->send_lock);
  DWORD error = WinHttpWebSocketSend(
    connection->websocket,
    WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE,
    (PVOID)text,
    (DWORD)strlen(text)
  );
  LeaveCriticalSection(&connection->send_lock);
  return error == NO_ERROR;
}

static BOOL websocket_send_binary(
  HLConnection *connection, BYTE kind, const char *channel, const BYTE *data, DWORD size
) {
  if (!connection || !connection->websocket ||
      InterlockedCompareExchange(&connection->closing, 0, 0)) {
    return FALSE;
  }
  BYTE *frame = (BYTE *)malloc((size_t)size + 5);
  if (!frame) return FALSE;
  unsigned long value = strtoul(channel, NULL, 10);
  frame[0] = kind;
  frame[1] = (BYTE)((value >> 24) & 0xff);
  frame[2] = (BYTE)((value >> 16) & 0xff);
  frame[3] = (BYTE)((value >> 8) & 0xff);
  frame[4] = (BYTE)(value & 0xff);
  if (size) memcpy(frame + 5, data, size);
  EnterCriticalSection(&connection->send_lock);
  DWORD error = WinHttpWebSocketSend(
    connection->websocket,
    WINHTTP_WEB_SOCKET_BINARY_MESSAGE_BUFFER_TYPE,
    frame,
    size + 5
  );
  LeaveCriticalSection(&connection->send_lock);
  free(frame);
  return error == NO_ERROR;
}

/* `result_json` is the JSON text of the result object. */
static BOOL send_rpc_result(HLConnection *connection, const char *id, const char *result_json) {
  size_t needed = strlen(id) + strlen(result_json) + 64;
  char *json = (char *)malloc(needed);
  if (!json) return FALSE;
  snprintf(json, needed, "{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":%s}", id, result_json);
  BOOL ok = websocket_send(connection, json);
  free(json);
  return ok;
}

static BOOL send_rpc_error(HLConnection *connection, const char *id, int code, const char *message) {
  char *escaped = json_escape(message ? message : "error");
  if (!escaped) return FALSE;
  size_t needed = strlen(id) + strlen(escaped) + 96;
  char *json = (char *)malloc(needed);
  if (!json) {
    free(escaped);
    return FALSE;
  }
  snprintf(
    json, needed,
    "{\"jsonrpc\":\"2.0\",\"id\":%s,\"error\":{\"code\":%d,\"message\":\"%s\"}}",
    id, code, escaped
  );
  BOOL ok = websocket_send(connection, json);
  free(json);
  free(escaped);
  return ok;
}

static BOOL send_stream_data(
  HLConnection *connection, const char *id, const BYTE *data, DWORD size
) {
  return websocket_send_binary(connection, 1, id, data, size);
}

static BOOL send_stream_exit(HLConnection *connection, const char *id, DWORD status) {
  char json[160];
  snprintf(
    json, sizeof(json),
    "{\"jsonrpc\":\"2.0\",\"method\":\"shell.exit\",\"params\":{\"channel\":%s,\"status\":%lu}}",
    id, (unsigned long)status
  );
  return websocket_send(connection, json);
}

static void queue_init(HLQueue *queue) {
  ZeroMemory(queue, sizeof(*queue));
  InitializeCriticalSection(&queue->lock);
  InitializeConditionVariable(&queue->ready);
}

static void free_item(HLItem *item) {
  if (!item) return;
  free(item->data);
  free(item);
}

/* Frees undelivered items; the queue must have no remaining users. */
static void queue_destroy(HLQueue *queue) {
  HLItem *item = queue->head;
  while (item) {
    HLItem *next = item->next;
    free_item(item);
    item = next;
  }
  queue->head = NULL;
  queue->tail = NULL;
  DeleteCriticalSection(&queue->lock);
}

/* Takes ownership of data whether or not the push succeeds. */
static BOOL queue_push(HLQueue *queue, int kind, BYTE *data, DWORD size, size_t limit) {
  HLItem *item = (HLItem *)calloc(1, sizeof(HLItem));
  if (!item) {
    free(data);
    return FALSE;
  }
  item->kind = kind;
  item->data = data;
  item->size = size;

  EnterCriticalSection(&queue->lock);
  BOOL ok = !queue->closed && (!limit || queue->bytes + size <= limit);
  if (ok) {
    if (queue->tail) queue->tail->next = item;
    else queue->head = item;
    queue->tail = item;
    queue->bytes += size;
    WakeConditionVariable(&queue->ready);
  }
  LeaveCriticalSection(&queue->lock);

  if (!ok) free_item(item);
  return ok;
}

/* Blocks for the next item; returns NULL once the queue has been closed. */
static HLItem *queue_pop(HLQueue *queue) {
  HLItem *item = NULL;
  EnterCriticalSection(&queue->lock);
  while (!queue->head && !queue->closed) {
    SleepConditionVariableCS(&queue->ready, &queue->lock, INFINITE);
  }
  if (!queue->closed) {
    item = queue->head;
    queue->head = item->next;
    if (!queue->head) queue->tail = NULL;
    queue->bytes -= item->size;
    item->next = NULL;
  }
  LeaveCriticalSection(&queue->lock);
  return item;
}

/* Closes the queue and reports whether it was already closed. */
static BOOL queue_close(HLQueue *queue) {
  EnterCriticalSection(&queue->lock);
  BOOL was_closed = queue->closed;
  queue->closed = TRUE;
  WakeAllConditionVariable(&queue->ready);
  LeaveCriticalSection(&queue->lock);
  return was_closed;
}

/* Callers hold connection->state_lock; only linked streams are live. */
static HLStream *find_stream_locked(HLConnection *connection, const char *id) {
  for (HLStream *stream = connection->streams; stream; stream = stream->next) {
    if (strcmp(stream->id, id) == 0) return stream;
  }
  return NULL;
}

static void unlink_stream_locked(HLConnection *connection, HLStream *target) {
  HLStream **cursor = &connection->streams;
  while (*cursor) {
    if (*cursor == target) {
      *cursor = target->next;
      target->next = NULL;
      return;
    }
    cursor = &(*cursor)->next;
  }
}

/* Callers hold connection->state_lock. Never blocks. */
static void stop_stream_locked(HLStream *stream) {
  if (!stream || stream->stopping) return;
  stream->stopping = TRUE;
  queue_close(&stream->input);
  if (stream->input_thread) CancelSynchronousIo(stream->input_thread);
  if (stream->job) TerminateJobObject(stream->job, 1);
}

/* The shell exited: end the rest of its tree so inherited stdout handles close. */
static VOID CALLBACK stream_process_exited(PVOID context, BOOLEAN timed_out) {
  (void)timed_out;
  HLStream *stream = (HLStream *)context;
  TerminateJobObject(stream->job, 1);
}

static DWORD WINAPI stream_input_thread(LPVOID context) {
  HLStream *stream = (HLStream *)context;
  HLConnection *connection = stream->connection;

  for (;;) {
    HLItem *item = queue_pop(&stream->input);
    if (!item) break;
    DWORD written = 0;
    BOOL ok = WriteFile(
      stream->stdin_write, item->data, item->size, &written, NULL) &&
      written == item->size;
    free_item(item);
    if (ok) continue;

    BOOL stopped = queue_close(&stream->input);
    if (!stopped &&
        !InterlockedCompareExchange(&connection->closing, 0, 0) &&
        WaitForSingleObject(stream->process.hProcess, 0) == WAIT_TIMEOUT) {
      TerminateJobObject(stream->job, 1);
    }
    break;
  }
  return 0;
}

static DWORD WINAPI stream_output_thread(LPVOID context) {
  HLStream *stream = (HLStream *)context;
  HLConnection *connection = stream->connection;
  BYTE buffer[4096];
  DWORD count = 0;

  while (ReadFile(stream->stdout_read, buffer, sizeof(buffer), &count, NULL)) {
    if (!count) break;
    if (!send_stream_data(connection, stream->id, buffer, count)) {
      /* Nobody can drain this shell any more; do not leave it blocked on stdout. */
      TerminateJobObject(stream->job, 1);
      break;
    }
  }

  WaitForSingleObject(stream->process.hProcess, INFINITE);
  DWORD status = 1;
  GetExitCodeProcess(stream->process.hProcess, &status);

  EnterCriticalSection(&connection->state_lock);
  unlink_stream_locked(connection, stream);
  LeaveCriticalSection(&connection->state_lock);

  if (!InterlockedCompareExchange(&connection->closing, 0, 0)) {
    send_stream_exit(connection, stream->id, status);
  }

  if (stream->exit_wait) UnregisterWaitEx(stream->exit_wait, INVALID_HANDLE_VALUE);
  TerminateJobObject(stream->job, 1);
  queue_close(&stream->input);
  do {
    CancelSynchronousIo(stream->input_thread);
  } while (WaitForSingleObject(stream->input_thread, 100) == WAIT_TIMEOUT);

  CloseHandle(stream->input_thread);
  CloseHandle(stream->stdin_write);
  CloseHandle(stream->stdout_read);
  CloseHandle(stream->process.hThread);
  CloseHandle(stream->process.hProcess);
  CloseHandle(stream->job);
  queue_destroy(&stream->input);
  CloseHandle(stream->output_thread);
  free(stream->id);
  free(stream);

  InterlockedDecrement(&connection->workers);
  return 0;
}

static BOOL open_stream(HLConnection *connection, const char *id) {
  SECURITY_ATTRIBUTES security = {
    sizeof(SECURITY_ATTRIBUTES), NULL, TRUE
  };
  HANDLE input_read = NULL, input_write = NULL;
  HANDLE output_read = NULL, output_write = NULL;
  HANDLE job = NULL;
  HLStream *stream = NULL;
  PROCESS_INFORMATION process;
  ZeroMemory(&process, sizeof(process));

  if (!CreatePipe(&input_read, &input_write, &security, 0)) goto fail;
  if (!SetHandleInformation(input_write, HANDLE_FLAG_INHERIT, 0)) goto fail;
  if (!CreatePipe(&output_read, &output_write, &security, 0)) goto fail;
  if (!SetHandleInformation(output_read, HANDLE_FLAG_INHERIT, 0)) goto fail;

  job = CreateJobObjectW(NULL, NULL);
  if (!job) goto fail;

  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
  ZeroMemory(&limits, sizeof(limits));
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(
      job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) {
    goto fail;
  }

  STARTUPINFOW startup;
  ZeroMemory(&startup, sizeof(startup));
  startup.cb = sizeof(startup);
  startup.dwFlags = STARTF_USESTDHANDLES;
  startup.hStdInput = input_read;
  startup.hStdOutput = output_write;
  startup.hStdError = output_write;

  wchar_t comspec[32768];
  if (g_use_posix_shell) {
    wcscpy(comspec, g_posix_shell);
  } else {
    DWORD n = GetEnvironmentVariableW(
      L"ComSpec", comspec, (DWORD)(sizeof(comspec) / sizeof(comspec[0])));
    if (!n || n >= sizeof(comspec) / sizeof(comspec[0])) wcscpy(comspec, L"cmd.exe");
  }

  size_t command_capacity = wcslen(comspec) + 64;
  wchar_t *command = (wchar_t *)calloc(command_capacity, sizeof(wchar_t));
  if (!command) goto fail;
  if (g_use_posix_shell) {
    swprintf(command, command_capacity, L"\"%ls\"", comspec);
  } else {
    swprintf(
      command,
      command_capacity,
      L"\"%ls\" /D /Q /K \"@echo off & prompt $H\"",
      comspec
    );
  }

  BOOL created = CreateProcessW(
    comspec,
    command,
    NULL,
    NULL,
    TRUE,
    CREATE_NO_WINDOW | CREATE_SUSPENDED,
    NULL,
    NULL,
    &startup,
    &process
  );
  free(command);
  if (!created) goto fail;

  CloseHandle(input_read);
  input_read = NULL;
  CloseHandle(output_write);
  output_write = NULL;

  if (!AssignProcessToJobObject(job, process.hProcess)) goto fail_process;

  stream = (HLStream *)calloc(1, sizeof(HLStream));
  if (!stream) goto fail_process;
  stream->id = dup_text(id);
  if (!stream->id) goto fail_process;
  stream->process = process;
  stream->job = job;
  stream->stdin_write = input_write;
  stream->stdout_read = output_read;
  stream->connection = connection;
  queue_init(&stream->input);

  /* Publish the stream and start both pumps under state_lock so neither
   * thread can reap it before it is fully linked. */
  EnterCriticalSection(&connection->state_lock);
  stream->input_thread = CreateThread(NULL, 0, stream_input_thread, stream, 0, NULL);
  if (stream->input_thread) {
    InterlockedIncrement(&connection->workers);
    stream->output_thread = CreateThread(NULL, 0, stream_output_thread, stream, 0, NULL);
    if (!stream->output_thread) {
      InterlockedDecrement(&connection->workers);
      queue_close(&stream->input);
      WaitForSingleObject(stream->input_thread, INFINITE);
      CloseHandle(stream->input_thread);
      stream->input_thread = NULL;
    }
  }
  if (!stream->output_thread) {
    LeaveCriticalSection(&connection->state_lock);
    queue_destroy(&stream->input);
    goto fail_process;
  }
  stream->next = connection->streams;
  connection->streams = stream;
  if (!RegisterWaitForSingleObject(
      &stream->exit_wait, process.hProcess, stream_process_exited, stream,
      INFINITE, WT_EXECUTEONLYONCE)) {
    stream->exit_wait = NULL;
  }
  LeaveCriticalSection(&connection->state_lock);

  /* The shell is still suspended: answer first, so no output precedes the result. */
  send_rpc_result(connection, id, "{}");
  if (ResumeThread(process.hThread) == (DWORD)-1) {
    EnterCriticalSection(&connection->state_lock);
    stop_stream_locked(stream);
    LeaveCriticalSection(&connection->state_lock);
  }
  return TRUE;

fail_process:
  TerminateProcess(process.hProcess, 1);
  if (process.hThread) CloseHandle(process.hThread);
  if (process.hProcess) CloseHandle(process.hProcess);
  if (stream) {
    free(stream->id);
    free(stream);
  }
fail:
  if (job) CloseHandle(job);
  if (input_read) CloseHandle(input_read);
  if (input_write) CloseHandle(input_write);
  if (output_read) CloseHandle(output_read);
  if (output_write) CloseHandle(output_write);
  return FALSE;
}


/* status 0 = done, 44 = not found (error 2), anything else = I/O error 3. */
static BOOL send_file_result(
  HLConnection *connection,
  const char *id,
  int status,
  const char *error_text
) {
  if (status == 0) return send_rpc_result(connection, id, "{}");
  return send_rpc_error(connection, id, status == 44 ? 2 : 3, error_text && *error_text ? error_text : "file operation failed");
}

static BOOL send_file_data(
  HLConnection *connection,
  const char *id,
  const BYTE *data,
  DWORD size
) {
  return websocket_send_binary(connection, 2, id, data, size);
}

/* Callers hold connection->state_lock. */
static HLFileWrite *find_write_locked(HLConnection *connection, const char *id) {
  for (HLFileWrite *state = connection->writes; state; state = state->next) {
    if (strcmp(state->id, id) == 0) return state;
  }
  return NULL;
}

static void unlink_write_locked(HLConnection *connection, HLFileWrite *target) {
  HLFileWrite **cursor = &connection->writes;
  while (*cursor) {
    if (*cursor == target) {
      *cursor = target->next;
      target->next = NULL;
      return;
    }
    cursor = &(*cursor)->next;
  }
}

static void destroy_write(HLFileWrite *state, BOOL remove_temp) {
  if (!state) return;
  if (state->file && state->file != INVALID_HANDLE_VALUE) {
    CloseHandle(state->file);
    state->file = NULL;
  }
  if (remove_temp && state->temp_path) DeleteFileW(state->temp_path);
  queue_destroy(&state->items);
  free(state->id);
  free(state->path);
  free(state->temp_path);
  free(state);
}

static BOOL ensure_parent_directories(const wchar_t *path) {
  wchar_t *copy = _wcsdup(path);
  if (!copy) return FALSE;

  wchar_t *slash = wcsrchr(copy, L'\\');
  wchar_t *forward = wcsrchr(copy, L'/');
  if (forward && (!slash || forward > slash)) slash = forward;
  if (!slash) {
    free(copy);
    return TRUE;
  }
  *slash = 0;

  size_t length = wcslen(copy);
  for (size_t i = 0; i <= length; i++) {
    if ((copy[i] == L'\\' || copy[i] == L'/' || copy[i] == 0) && i > 2) {
      wchar_t saved = copy[i];
      copy[i] = 0;
      if (!CreateDirectoryW(copy, NULL)) {
        DWORD error = GetLastError();
        if (error != ERROR_ALREADY_EXISTS) {
          copy[i] = saved;
          free(copy);
          return FALSE;
        }
      }
      copy[i] = saved;
    }
  }

  free(copy);
  return TRUE;
}

enum { HL_FILE_READ = 1, HL_FILE_REMOVE = 2 };

/* A read or remove running on its own thread. Reads stay linked in
 * connection->reads so $/cancelRequest can stop them between chunks. */
struct HLFileTask {
  HLConnection *connection;
  int kind;
  char *id;
  char *path;
  volatile LONG cancelled;
  HLFileTask *next;
};

static void handle_file_read(
  HLConnection *connection,
  HLFileTask *task,
  const char *id,
  const char *path_utf8
) {
  wchar_t *path = utf8_to_wide(path_utf8);
  if (!path) {
    send_file_result(connection, id, 1, "invalid path");
    return;
  }

  HANDLE file = CreateFileW(
    path,
    GENERIC_READ,
    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
    NULL,
    OPEN_EXISTING,
    FILE_ATTRIBUTE_NORMAL,
    NULL
  );
  free(path);

  if (file == INVALID_HANDLE_VALUE) {
    DWORD error = GetLastError();
    if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) {
      send_file_result(connection, id, 44, "file not found");
    } else {
      send_file_result(connection, id, 1, "file open failed");
    }
    return;
  }

  BYTE *buffer = (BYTE *)malloc(65536);
  BOOL ok = buffer != NULL;
  BOOL cancelled = FALSE;
  unsigned long long total = 0;
  while (ok) {
    if (InterlockedCompareExchange(&task->cancelled, 0, 0)) {
      cancelled = TRUE;
      break;
    }
    DWORD count = 0;
    if (!ReadFile(file, buffer, 65536, &count, NULL)) {
      ok = FALSE;
      break;
    }
    if (!count) break;
    if (!send_file_data(connection, id, buffer, count)) {
      ok = FALSE;
      break;
    }
    total += count;
  }
  free(buffer);
  CloseHandle(file);

  if (cancelled) {
    send_rpc_error(connection, id, -32800, "cancelled");
  } else if (ok) {
    char result[64];
    snprintf(result, sizeof(result), "{\"size\":%llu}", total);
    send_rpc_result(connection, id, result);
  } else {
    send_file_result(connection, id, 1, "file read failed");
  }
}

/* Drains one file write: open temp, append chunks in order, then commit or abort. */
static DWORD WINAPI file_write_thread(LPVOID context) {
  HLFileWrite *state = (HLFileWrite *)context;
  HLConnection *connection = state->connection;
  BOOL failed = FALSE;
  BOOL committed = FALSE;

  if (!ensure_parent_directories(state->path)) {
    failed = TRUE;
    send_file_result(connection, state->id, 1, "invalid or uncreatable path");
  } else {
    state->file = CreateFileW(
      state->temp_path,
      GENERIC_WRITE,
      0,
      NULL,
      CREATE_ALWAYS,
      FILE_ATTRIBUTE_NORMAL,
      NULL
    );
    if (state->file == INVALID_HANDLE_VALUE) {
      state->file = NULL;
      failed = TRUE;
      send_file_result(connection, state->id, 1, "failed to open temporary file");
    }
  }

  for (;;) {
    HLItem *item = queue_pop(&state->items);
    if (!item) break;
    if (item->kind == HL_ITEM_COMMIT) {
      free_item(item);
      committed = TRUE;
      break;
    }
    if (!failed) {
      DWORD written = 0;
      if (!WriteFile(state->file, item->data, item->size, &written, NULL) ||
          written != item->size) {
        failed = TRUE;
        send_file_result(connection, state->id, 1, "file write failed");
      }
    }
    free_item(item);
  }

  EnterCriticalSection(&connection->state_lock);
  unlink_write_locked(connection, state);
  LeaveCriticalSection(&connection->state_lock);

  BOOL moved = FALSE;
  if (committed && !failed) {
    BOOL ok = FlushFileBuffers(state->file);
    CloseHandle(state->file);
    state->file = NULL;
    if (ok) {
      ok = MoveFileExW(
        state->temp_path,
        state->path,
        MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH
      );
    }
    moved = ok;
    send_file_result(connection, state->id, ok ? 0 : 1, ok ? NULL : "file commit failed");
  }
  destroy_write(state, !moved);

  InterlockedDecrement(&connection->workers);
  return 0;
}

static void handle_file_write_open(
  HLConnection *connection,
  const char *id,
  const char *path_utf8,
  unsigned long long size
) {
  wchar_t *path = utf8_to_wide(path_utf8);
  if (!path) {
    send_file_result(connection, id, 1, "invalid path");
    return;
  }

  wchar_t tag[33];
  size_t tag_length = 0;
  for (const char *c = id; *c && tag_length < 32; c++) {
    if ((*c >= '0' && *c <= '9') || (*c >= 'a' && *c <= 'z') ||
        (*c >= 'A' && *c <= 'Z') || *c == '-' || *c == '_') {
      tag[tag_length++] = (wchar_t)*c;
    }
  }
  tag[tag_length] = 0;

  size_t temp_chars = wcslen(path) + 128;
  wchar_t *temp = (wchar_t *)calloc(temp_chars, sizeof(wchar_t));
  HLFileWrite *state = (HLFileWrite *)calloc(1, sizeof(HLFileWrite));
  char *state_id = dup_text(id);
  if (!temp || !state || !state_id) {
    free(path);
    free(temp);
    free(state);
    free(state_id);
    send_file_result(connection, id, 1, "out of memory");
    return;
  }
  swprintf(
    temp,
    temp_chars,
    L"%ls.hostlink.%lu.%ls.%lu",
    path,
    GetCurrentProcessId(),
    tag,
    GetTickCount()
  );
  state->id = state_id;
  state->size = size;
  state->path = path;
  state->temp_path = temp;
  state->connection = connection;
  queue_init(&state->items);
  /* An empty file commits at once; nothing else will arrive for it. */
  if (size == 0) queue_push(&state->items, HL_ITEM_COMMIT, NULL, 0, 0);

  EnterCriticalSection(&connection->state_lock);
  HLFileWrite *previous = find_write_locked(connection, id);
  if (previous) {
    /* Its worker removes the abandoned temporary file. */
    unlink_write_locked(connection, previous);
    queue_close(&previous->items);
  }
  InterlockedIncrement(&connection->workers);
  HANDLE thread = CreateThread(NULL, 0, file_write_thread, state, 0, NULL);
  if (thread && size > 0) {
    state->next = connection->writes;
    connection->writes = state;
  } else if (!thread) {
    InterlockedDecrement(&connection->workers);
  }
  LeaveCriticalSection(&connection->state_lock);

  if (!thread) {
    destroy_write(state, FALSE);
    send_file_result(connection, id, 1, "failed to start file writer");
    return;
  }
  CloseHandle(thread);
}

/* Takes ownership of bytes. Data past the declared size fails the write; data
 * for a write that already committed, failed or was cancelled is dropped. */
static void handle_file_write_data(
  HLConnection *connection,
  const char *id,
  BYTE *bytes,
  DWORD size
) {
  int error_code = 0;
  const char *error_text = NULL;

  EnterCriticalSection(&connection->state_lock);
  HLFileWrite *state = find_write_locked(connection, id);
  if (state) {
    if (state->received + size > state->size) {
      error_code = 6;
      error_text = "file write received more bytes than declared";
      unlink_write_locked(connection, state);
      queue_close(&state->items);
    } else if (!queue_push(&state->items, HL_ITEM_DATA, bytes, size, 0)) {
      error_code = 3;
      error_text = "out of memory";
      unlink_write_locked(connection, state);
      queue_close(&state->items);
    } else {
      bytes = NULL;
      state->received += size;
      if (state->received == state->size) {
        /* Complete: commit, and stop routing data to it. */
        queue_push(&state->items, HL_ITEM_COMMIT, NULL, 0, 0);
        unlink_write_locked(connection, state);
      }
    }
  }
  LeaveCriticalSection(&connection->state_lock);

  free(bytes);
  if (error_code) send_rpc_error(connection, id, error_code, error_text);
}

/* $/cancelRequest: stop a write (its worker removes the temporary file) or a read. */
static void handle_cancel(HLConnection *connection, const char *id) {
  BOOL write_cancelled = FALSE;
  EnterCriticalSection(&connection->state_lock);
  HLFileWrite *state = find_write_locked(connection, id);
  if (state) {
    unlink_write_locked(connection, state);
    queue_close(&state->items);
    write_cancelled = TRUE;
  }
  for (HLFileTask *task = connection->reads; task; task = task->next) {
    if (strcmp(task->id, id) == 0) InterlockedExchange(&task->cancelled, 1);
  }
  LeaveCriticalSection(&connection->state_lock);
  if (write_cancelled) send_rpc_error(connection, id, -32800, "cancelled");
}

static void handle_file_remove(
  HLConnection *connection,
  const char *id,
  const char *path_utf8
) {
  wchar_t *path = utf8_to_wide(path_utf8);
  if (!path) {
    send_file_result(connection, id, 1, "invalid path");
    return;
  }

  DWORD attrs = GetFileAttributesW(path);
  if (attrs == INVALID_FILE_ATTRIBUTES) {
    DWORD error = GetLastError();
    free(path);
    if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) {
      send_file_result(connection, id, 0, NULL);
    } else {
      send_file_result(connection, id, 1, "file lookup failed");
    }
    return;
  }

  BOOL ok = DeleteFileW(path);
  free(path);
  send_file_result(
    connection,
    id,
    ok ? 0 : 1,
    ok ? NULL : "file remove failed"
  );
}

static DWORD WINAPI file_task_thread(LPVOID context) {
  HLFileTask *task = (HLFileTask *)context;
  HLConnection *connection = task->connection;
  if (task->kind == HL_FILE_READ) handle_file_read(connection, task, task->id, task->path);
  else handle_file_remove(connection, task->id, task->path);
  EnterCriticalSection(&connection->state_lock);
  for (HLFileTask **cursor = &connection->reads; *cursor; cursor = &(*cursor)->next) {
    if (*cursor == task) {
      *cursor = task->next;
      break;
    }
  }
  LeaveCriticalSection(&connection->state_lock);
  free(task->id);
  free(task->path);
  free(task);
  InterlockedDecrement(&connection->workers);
  return 0;
}

/* Runs a read or remove off the receive loop. Takes ownership of path. */
static void start_file_task(HLConnection *connection, int kind, const char *id, char *path) {
  HLFileTask *task = (HLFileTask *)calloc(1, sizeof(HLFileTask));
  char *task_id = dup_text(id);
  if (!task || !task_id) {
    free(task);
    free(task_id);
    free(path);
    send_file_result(connection, id, 1, "out of memory");
    return;
  }
  task->connection = connection;
  task->kind = kind;
  task->id = task_id;
  task->path = path;

  InterlockedIncrement(&connection->workers);
  EnterCriticalSection(&connection->state_lock);
  task->next = connection->reads;
  connection->reads = task;
  HANDLE thread = CreateThread(NULL, 0, file_task_thread, task, 0, NULL);
  if (!thread) connection->reads = task->next;
  LeaveCriticalSection(&connection->state_lock);
  if (!thread) {
    InterlockedDecrement(&connection->workers);
    free(task->id);
    free(task->path);
    free(task);
    send_file_result(connection, id, 1, "failed to start file worker");
    return;
  }
  CloseHandle(thread);
}

/*
 * Runs on the WebSocket receive thread. It parses and routes only: nothing
 * here may wait on a shell pipe or the disk, and nothing may send while
 * holding state_lock.
 */
static void handle_message(HLConnection *connection, const char *json) {
  char *method = json_get_string(json, "method");
  unsigned long long id_value = 0;
  BOOL has_id = json_get_uint(json, "id", &id_value);
  char id[32];
  snprintf(id, sizeof(id), "%llu", id_value);

  if (!method) {
    /* A response: only the hello (id 1) is answered to us. */
    if (has_id && id_value == 1 && strstr(json, "\"error\"")) {
      char *reason = json_get_string(json, "message");
      fprintf(stderr, "HostLink refused this profile: %s\n", reason ? reason : json);
      free(reason);
      InterlockedExchange(&connection->replaced, 1);
    } else if (has_id && id_value == 1) {
      char *device_key = json_get_string(json, "deviceKey");
      if (device_key && *device_key) {
        free(g_device_key);
        g_device_key = device_key;
      } else {
        free(device_key);
      }
      fprintf(stderr, "HostLink connected\n");
    }
    return;
  }

  if (strcmp(method, "hostlink.pairing") == 0) {
    char *code = json_get_string(json, "code");
    unsigned long long seconds = 600;
    json_get_uint(json, "expiresInSec", &seconds);
    fprintf(stderr, "HostLink pairing code: %s\nApprove it on the Host machine within %llu minutes: npm run host:approve -- %s\n",
            code ? code : "?", (seconds + 30) / 60, code ? code : "?");
    free(code);
  } else if (strcmp(method, "hostlink.replaced") == 0) {
    InterlockedExchange(&connection->replaced, 1);
  } else if (strcmp(method, "shell.open") == 0 && has_id) {
    EnterCriticalSection(&connection->state_lock);
    BOOL exists = find_stream_locked(connection, id) != NULL;
    LeaveCriticalSection(&connection->state_lock);
    if (exists) send_rpc_error(connection, id, 5, "shell channel is already open");
    else if (!open_stream(connection, id)) send_rpc_error(connection, id, 5, g_use_posix_shell ? "failed to start the HOSTLINK_SHELL shell" : "failed to start cmd.exe");
  } else if (strcmp(method, "shell.close") == 0) {
    unsigned long long channel = 0;
    if (json_get_uint(json, "channel", &channel)) {
      char channel_id[32];
      snprintf(channel_id, sizeof(channel_id), "%llu", channel);
      EnterCriticalSection(&connection->state_lock);
      stop_stream_locked(find_stream_locked(connection, channel_id));
      LeaveCriticalSection(&connection->state_lock);
    }
  } else if (strcmp(method, "file.read") == 0 && has_id) {
    char *path = json_get_string(json, "path");
    if (path) start_file_task(connection, HL_FILE_READ, id, path);
    else send_rpc_error(connection, id, -32602, "missing file path");
  } else if (strcmp(method, "file.write") == 0 && has_id) {
    char *path = json_get_string(json, "path");
    unsigned long long size = 0;
    if (path && json_get_uint(json, "size", &size)) handle_file_write_open(connection, id, path, size);
    else send_rpc_error(connection, id, -32602, "missing file path or size");
    free(path);
  } else if (strcmp(method, "file.remove") == 0 && has_id) {
    char *path = json_get_string(json, "path");
    if (path) start_file_task(connection, HL_FILE_REMOVE, id, path);
    else send_rpc_error(connection, id, -32602, "missing file path");
  } else if (strcmp(method, "$/cancelRequest") == 0) {
    /* A notification: its only "id" is the one inside params. */
    if (has_id) handle_cancel(connection, id);
  } else if (has_id) {
    send_rpc_error(connection, id, -32601, "unsupported method");
  }
  free(method);
}

/* One binary message: kind, big-endian channel, payload. */
static void handle_binary(HLConnection *connection, const BYTE *data, size_t length) {
  if (length < 5) return;
  unsigned long channel_value =
    ((unsigned long)data[1] << 24) | ((unsigned long)data[2] << 16) |
    ((unsigned long)data[3] << 8) | (unsigned long)data[4];
  char channel[32];
  snprintf(channel, sizeof(channel), "%lu", channel_value);
  DWORD size = (DWORD)(length - 5);
  BYTE *bytes = (BYTE *)malloc(size ? size : 1);
  if (!bytes) return;
  if (size) memcpy(bytes, data + 5, size);

  if (data[0] == 2) {
    handle_file_write_data(connection, channel, bytes, size);
    return;
  }
  if (data[0] != 1) {
    free(bytes);
    return;
  }
  EnterCriticalSection(&connection->state_lock);
  HLStream *stream = find_stream_locked(connection, channel);
  if (stream && !stream->stopping) {
    if (queue_push(&stream->input, HL_ITEM_DATA, bytes, size, HOSTLINK_MAX_STDIN_BACKLOG)) {
      bytes = NULL;
    } else {
      /* Backlog exceeded: end the shell; its shell.exit follows. */
      stop_stream_locked(stream);
    }
  }
  LeaveCriticalSection(&connection->state_lock);
  free(bytes);
}

static wchar_t *websocket_to_http_url(const wchar_t *websocket_url) {
  size_t length = wcslen(websocket_url);
  wchar_t *url = (wchar_t *)calloc(length + 8, sizeof(wchar_t));
  if (!url) return NULL;
  if (_wcsnicmp(websocket_url, L"wss://", 6) == 0) {
    wcscpy(url, L"https://");
    wcscat(url, websocket_url + 6);
  } else if (_wcsnicmp(websocket_url, L"ws://", 5) == 0) {
    wcscpy(url, L"http://");
    wcscat(url, websocket_url + 5);
  } else {
    free(url);
    return NULL;
  }
  return url;
}

static int connect_websocket(HLConnection *connection, const wchar_t *websocket_url) {
  wchar_t *http_url = websocket_to_http_url(websocket_url);
  if (!http_url) return 0;

  const char *stage = "parse url";
  HINTERNET request = NULL;
  DWORD http_status = 0;

  URL_COMPONENTS parts;
  ZeroMemory(&parts, sizeof(parts));
  parts.dwStructSize = sizeof(parts);
  parts.dwHostNameLength = (DWORD)-1;
  parts.dwUrlPathLength = (DWORD)-1;
  parts.dwExtraInfoLength = (DWORD)-1;
  if (!WinHttpCrackUrl(http_url, 0, 0, &parts)) {
    print_win32_error("WinHttpCrackUrl", GetLastError());
    free(http_url);
    return 0;
  }

  wchar_t *host = (wchar_t *)calloc(parts.dwHostNameLength + 1, sizeof(wchar_t));
  size_t path_length = parts.dwUrlPathLength + parts.dwExtraInfoLength;
  wchar_t *path = (wchar_t *)calloc(path_length + 2, sizeof(wchar_t));
  if (!host || !path) {
    free(host);
    free(path);
    free(http_url);
    return 0;
  }
  wcsncpy(host, parts.lpszHostName, parts.dwHostNameLength);
  host[parts.dwHostNameLength] = 0;
  if (parts.dwUrlPathLength) {
    wcsncpy(path, parts.lpszUrlPath, parts.dwUrlPathLength);
  }
  if (parts.dwExtraInfoLength) {
    wcsncpy(
      path + parts.dwUrlPathLength,
      parts.lpszExtraInfo,
      parts.dwExtraInfoLength
    );
  }
  path[path_length] = 0;
  if (!*path) wcscpy(path, L"/");

  stage = "open session";
  connection->session = WinHttpOpen(
    L"HostLink/2 Windows native",
    WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
    WINHTTP_NO_PROXY_NAME,
    WINHTTP_NO_PROXY_BYPASS,
    0
  );
  if (!connection->session) goto fail;
  WinHttpSetTimeouts(connection->session, 30000, 30000, 30000, 30000);

  stage = "connect";
  connection->connect = WinHttpConnect(
    connection->session, host, parts.nPort, 0);
  if (!connection->connect) goto fail;

  DWORD flags = parts.nScheme == INTERNET_SCHEME_HTTPS
    ? WINHTTP_FLAG_SECURE
    : 0;
  stage = "open request";
  request = WinHttpOpenRequest(
    connection->connect,
    L"GET",
    path,
    NULL,
    WINHTTP_NO_REFERER,
    WINHTTP_DEFAULT_ACCEPT_TYPES,
    flags
  );
  if (!request) goto fail;
  stage = "enable upgrade";
  if (!WinHttpSetOption(
      request, WINHTTP_OPTION_UPGRADE_TO_WEB_SOCKET, NULL, 0)) goto fail;
  stage = "send request";
  if (!WinHttpSendRequest(
      request,
      L"Sec-WebSocket-Protocol: hostlink.v2\r\n",
      (DWORD)-1L,
      WINHTTP_NO_REQUEST_DATA,
      0,
      0,
      0)) goto fail;
  stage = "receive response";
  if (!WinHttpReceiveResponse(request, NULL)) goto fail;

  DWORD status_size = sizeof(http_status);
  WinHttpQueryHeaders(
    request,
    WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
    WINHTTP_HEADER_NAME_BY_INDEX,
    &http_status,
    &status_size,
    WINHTTP_NO_HEADER_INDEX
  );
  stage = "complete upgrade";
  connection->websocket = WinHttpWebSocketCompleteUpgrade(request, 0);
  if (!connection->websocket) goto fail;
  WinHttpCloseHandle(request);

  free(host);
  free(path);
  free(http_url);
  return 1;

fail:
  {
    /* Capture the error before any cleanup call can overwrite it. */
    DWORD error = GetLastError();
    if (request) WinHttpCloseHandle(request);
    if (http_status && http_status != 101) {
      fprintf(
        stderr,
        "HostLink WebSocket connect: server answered HTTP %lu instead of 101\n",
        (unsigned long)http_status
      );
    } else {
      char label[96];
      snprintf(label, sizeof(label), "HostLink WebSocket connect (%s)", stage);
      print_win32_error(label, error);
    }
  }
  free(host);
  free(path);
  free(http_url);
  return 0;
}

static void close_connection(HLConnection *connection) {
  InterlockedExchange(&connection->closing, 1);

  EnterCriticalSection(&connection->state_lock);
  for (HLStream *stream = connection->streams; stream; stream = stream->next) {
    stop_stream_locked(stream);
  }
  for (HLFileWrite *write = connection->writes; write; write = write->next) {
    queue_close(&write->items);
  }
  LeaveCriticalSection(&connection->state_lock);

  /* Stream, file reader and file writer threads each unlink and free themselves. */
  while (InterlockedCompareExchange(&connection->workers, 0, 0) > 0) {
    Sleep(10);
  }

  if (connection->websocket) {
    WinHttpWebSocketClose(
      connection->websocket,
      WINHTTP_WEB_SOCKET_SUCCESS_CLOSE_STATUS,
      NULL,
      0
    );
    WinHttpCloseHandle(connection->websocket);
  }
  if (connection->connect) WinHttpCloseHandle(connection->connect);
  if (connection->session) WinHttpCloseHandle(connection->session);
  connection->websocket = NULL;
  connection->connect = NULL;
  connection->session = NULL;
}

static int run_connection(const wchar_t *url, const char *profile) {
  HLConnection connection;
  ZeroMemory(&connection, sizeof(connection));
  InitializeCriticalSection(&connection.send_lock);
  InitializeCriticalSection(&connection.state_lock);

  int result = 1;
  if (!connect_websocket(&connection, url)) {
    result = 3;
    goto done;
  }

  char *escaped_profile = json_escape(profile);
  char *escaped_password = json_escape(g_password ? g_password : "");
  char *escaped_key = json_escape(g_device_key ? g_device_key : "");
  size_t hello_capacity = (escaped_profile ? strlen(escaped_profile) : 0)
    + (escaped_password ? strlen(escaped_password) : 0)
    + (escaped_key ? strlen(escaped_key) : 0) + 320;
  char *hello = (char *)malloc(hello_capacity);
  if (!hello || !escaped_profile || !escaped_password || !escaped_key) {
    free(hello);
    free(escaped_profile);
    free(escaped_password);
    free(escaped_key);
    goto done;
  }
  snprintf(
    hello,
    hello_capacity,
    "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"hostlink.hello\",\"params\":"
    "{\"profile\":\"%s\",\"kind\":\"shell\",\"shell\":\"%s\","
    "\"client\":{\"name\":\"hostlink-windows\",\"version\":\"3\"}%s%s%s%s%s%s}}",
    escaped_profile,
    g_use_posix_shell ? "sh" : "cmd",
    *escaped_password ? ",\"password\":\"" : "", escaped_password, *escaped_password ? "\"" : "",
    *escaped_key ? ",\"deviceKey\":\"" : "", escaped_key, *escaped_key ? "\"" : ""
  );
  free(escaped_profile);
  SecureZeroMemory(escaped_password, strlen(escaped_password));
  free(escaped_password);
  free(escaped_key);
  BOOL sent = websocket_send(&connection, hello);
  SecureZeroMemory(hello, strlen(hello));
  free(hello);
  if (!sent) goto done;
  fprintf(stderr, "HostLink connecting as profile %s\n", profile);

  /* Fragments accumulate until the final part of a message arrives. */
  BYTE *pending = NULL;
  size_t pending_length = 0;
  size_t pending_capacity = 0;
  BYTE receive[65536];

  while (!InterlockedCompareExchange(&connection.replaced, 0, 0)) {
    DWORD received = 0;
    WINHTTP_WEB_SOCKET_BUFFER_TYPE type;
    DWORD error = WinHttpWebSocketReceive(
      connection.websocket,
      receive,
      sizeof(receive),
      &received,
      &type
    );
    if (error != NO_ERROR) break;
    if (type == WINHTTP_WEB_SOCKET_CLOSE_BUFFER_TYPE) break;

    if (pending_length + received + 1 > pending_capacity) {
      size_t next = pending_capacity ? pending_capacity * 2 : 131072;
      while (next < pending_length + received + 1) next *= 2;
      BYTE *grown = (BYTE *)realloc(pending, next);
      if (!grown) break;
      pending = grown;
      pending_capacity = next;
    }
    if (received) memcpy(pending + pending_length, receive, received);
    pending_length += received;
    if (pending_length > HOSTLINK_MAX_PENDING) break;

    if (type == WINHTTP_WEB_SOCKET_UTF8_FRAGMENT_BUFFER_TYPE ||
        type == WINHTTP_WEB_SOCKET_BINARY_FRAGMENT_BUFFER_TYPE) {
      continue;
    }
    if (type == WINHTTP_WEB_SOCKET_BINARY_MESSAGE_BUFFER_TYPE) {
      handle_binary(&connection, pending, pending_length);
    } else if (type == WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE) {
      pending[pending_length] = 0;
      handle_message(&connection, (const char *)pending);
    }
    pending_length = 0;
  }

  free(pending);
  result = InterlockedCompareExchange(&connection.replaced, 0, 0) ? 75 : 1;

done:
  close_connection(&connection);
  DeleteCriticalSection(&connection.state_lock);
  DeleteCriticalSection(&connection.send_lock);
  return result;
}

/* Reads the Host's password from the console without echoing it. */
static char *read_console_password(const char *profile) {
  HANDLE input = CreateFileW(L"CONIN$", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING, 0, NULL);
  if (input == INVALID_HANDLE_VALUE) return NULL;
  DWORD mode = 0;
  GetConsoleMode(input, &mode);
  SetConsoleMode(input, (mode & ~ENABLE_ECHO_INPUT) | ENABLE_LINE_INPUT | ENABLE_PROCESSED_INPUT);
  fprintf(stderr, "HostLink password for profile %s: ", profile);
  wchar_t buffer[512];
  DWORD count = 0;
  BOOL ok = ReadConsoleW(input, buffer, 511, &count, NULL);
  SetConsoleMode(input, mode);
  CloseHandle(input);
  fprintf(stderr, "\n");
  if (!ok) return NULL;
  while (count && (buffer[count - 1] == L'\r' || buffer[count - 1] == L'\n')) count--;
  buffer[count] = 0;
  char *value = wide_to_utf8(buffer);
  SecureZeroMemory(buffer, sizeof(buffer));
  return value;
}

int wmain(int argc, wchar_t **argv) {
  /* Diagnostics must survive redirection and abrupt termination. */
  setvbuf(stderr, NULL, _IONBF, 0);
  if (argc != 3) {
    fwprintf(stderr, L"usage: hostlink.exe <ws-url> <profile-name>\n");
    return 2;
  }

  char *profile = wide_to_utf8(argv[2]);
  if (!profile || !*profile) {
    fprintf(stderr, "hostlink: invalid profile name\n");
    free(profile);
    return 2;
  }

  wchar_t password_buffer[512];
  DWORD password_length = GetEnvironmentVariableW(L"HOSTLINK_PASSWORD", password_buffer, 512);
  if (password_length > 0 && password_length < 512) {
    g_password = wide_to_utf8(password_buffer);
  } else {
    wchar_t ask[8];
    DWORD ask_length = GetEnvironmentVariableW(L"HOSTLINK_ASK_PASSWORD", ask, 8);
    if (ask_length == 1 && ask[0] == L'1') g_password = read_console_password(profile);
  }
  SecureZeroMemory(password_buffer, sizeof(password_buffer));

  DWORD shell_length = GetEnvironmentVariableW(
    L"HOSTLINK_SHELL", g_posix_shell, (DWORD)(sizeof(g_posix_shell) / sizeof(g_posix_shell[0])));
  if (shell_length > 0 && shell_length < sizeof(g_posix_shell) / sizeof(g_posix_shell[0])) {
    DWORD attributes = GetFileAttributesW(g_posix_shell);
    if (attributes != INVALID_FILE_ATTRIBUTES && !(attributes & FILE_ATTRIBUTE_DIRECTORY)) {
      g_use_posix_shell = TRUE;
    } else {
      fwprintf(stderr, L"hostlink: HOSTLINK_SHELL %ls is not a file; using cmd.exe\n", g_posix_shell);
    }
  }

  /* Reconnect promptly after a dropped session, but back off (with jitter)
   * while the endpoint keeps refusing, instead of hammering the edge proxy. */
  DWORD delay = 1000;
  for (;;) {
    int status = run_connection(argv[1], profile);
    if (status == 75) {
      free(profile);
      return 75;
    }
    if (status != 3) delay = 1000;
    Sleep(delay + GetTickCount() % (delay / 4 + 1));
    if (status == 3) delay = delay >= 7500 ? 15000 : delay * 2;
  }
}
