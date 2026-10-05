#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <winhttp.h>
#include <wincrypt.h>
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
  wchar_t *path;
  wchar_t *temp_path;
  HANDLE file;
  HLQueue items;
  HLConnection *connection;
  HLFileWrite *next;
};

struct HLConnection {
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

static char *base64_encode(const BYTE *data, DWORD size) {
  DWORD chars = 0;
  if (!CryptBinaryToStringA(
      data, size, CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF, NULL, &chars)) {
    return NULL;
  }
  char *out = (char *)malloc(chars ? chars : 1);
  if (!out) return NULL;
  if (!CryptBinaryToStringA(
      data, size, CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF, out, &chars)) {
    free(out);
    return NULL;
  }
  return out;
}

static BYTE *base64_decode(const char *text, DWORD *out_size) {
  DWORD size = 0;
  if (!CryptStringToBinaryA(text, 0, CRYPT_STRING_BASE64, NULL, &size, NULL, NULL)) {
    return NULL;
  }
  BYTE *out = (BYTE *)malloc(size ? size : 1);
  if (!out) return NULL;
  if (!CryptStringToBinaryA(text, 0, CRYPT_STRING_BASE64, out, &size, NULL, NULL)) {
    free(out);
    return NULL;
  }
  *out_size = size;
  return out;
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

static BOOL send_stream_data(
  HLConnection *connection, const char *id, const BYTE *data, DWORD size
) {
  char *encoded = base64_encode(data, size);
  char *escaped_id = json_escape(id);
  if (!encoded || !escaped_id) {
    free(encoded);
    free(escaped_id);
    return FALSE;
  }
  size_t needed = strlen(encoded) + strlen(escaped_id) + 80;
  char *json = (char *)malloc(needed);
  if (!json) {
    free(encoded);
    free(escaped_id);
    return FALSE;
  }
  snprintf(
    json, needed,
    "{\"type\":\"stream.data\",\"id\":\"%s\",\"data\":\"%s\"}\n",
    escaped_id, encoded
  );
  BOOL ok = websocket_send(connection, json);
  free(json);
  free(encoded);
  free(escaped_id);
  return ok;
}

static BOOL send_stream_exit(HLConnection *connection, const char *id, DWORD status) {
  char *escaped_id = json_escape(id);
  if (!escaped_id) return FALSE;
  size_t needed = strlen(escaped_id) + 80;
  char *json = (char *)malloc(needed);
  if (!json) {
    free(escaped_id);
    return FALSE;
  }
  snprintf(
    json, needed,
    "{\"type\":\"stream.exit\",\"id\":\"%s\",\"status\":%lu}\n",
    escaped_id, (unsigned long)status
  );
  BOOL ok = websocket_send(connection, json);
  free(json);
  free(escaped_id);
  return ok;
}

static BOOL send_stream_error(HLConnection *connection, const char *id, const char *message) {
  char *escaped_id = json_escape(id);
  char *escaped_message = json_escape(message ? message : "stream error");
  if (!escaped_id || !escaped_message) {
    free(escaped_id);
    free(escaped_message);
    return FALSE;
  }
  size_t needed = strlen(escaped_id) + strlen(escaped_message) + 96;
  char *json = (char *)malloc(needed);
  if (!json) {
    free(escaped_id);
    free(escaped_message);
    return FALSE;
  }
  snprintf(
    json, needed,
    "{\"type\":\"stream.error\",\"id\":\"%s\",\"message\":\"%s\"}\n",
    escaped_id, escaped_message
  );
  BOOL ok = websocket_send(connection, json);
  free(json);
  free(escaped_id);
  free(escaped_message);
  return ok;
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
      send_stream_error(connection, stream->id, "failed to write shell stdin");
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
  DWORD n = GetEnvironmentVariableW(
    L"ComSpec", comspec, (DWORD)(sizeof(comspec) / sizeof(comspec[0])));
  if (!n || n >= sizeof(comspec) / sizeof(comspec[0])) wcscpy(comspec, L"cmd.exe");

  size_t command_capacity = wcslen(comspec) + 64;
  wchar_t *command = (wchar_t *)calloc(command_capacity, sizeof(wchar_t));
  if (!command) goto fail;
  swprintf(
    command,
    command_capacity,
    L"\"%ls\" /D /Q /K \"@echo off & prompt $H\"",
    comspec
  );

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


static BOOL send_file_result(
  HLConnection *connection,
  const char *id,
  int status,
  const char *error_text
) {
  char *escaped_id = json_escape(id);
  char *escaped_error = error_text && *error_text ? json_escape(error_text) : NULL;
  if (!escaped_id || (error_text && *error_text && !escaped_error)) {
    free(escaped_id);
    free(escaped_error);
    return FALSE;
  }

  size_t needed = strlen(escaped_id) + (escaped_error ? strlen(escaped_error) : 0) + 128;
  char *json = (char *)malloc(needed);
  if (!json) {
    free(escaped_id);
    free(escaped_error);
    return FALSE;
  }

  if (escaped_error) {
    snprintf(
      json,
      needed,
      "{\"type\":\"file.result\",\"id\":\"%s\",\"status\":%d,\"error\":\"%s\"}\n",
      escaped_id,
      status,
      escaped_error
    );
  } else {
    snprintf(
      json,
      needed,
      "{\"type\":\"file.result\",\"id\":\"%s\",\"status\":%d}\n",
      escaped_id,
      status
    );
  }

  BOOL ok = websocket_send(connection, json);
  free(json);
  free(escaped_id);
  free(escaped_error);
  return ok;
}

static BOOL send_file_data(
  HLConnection *connection,
  const char *id,
  const BYTE *data,
  DWORD size
) {
  char *encoded = base64_encode(data, size);
  char *escaped_id = json_escape(id);
  if (!encoded || !escaped_id) {
    free(encoded);
    free(escaped_id);
    return FALSE;
  }

  size_t needed = strlen(encoded) + strlen(escaped_id) + 80;
  char *json = (char *)malloc(needed);
  if (!json) {
    free(encoded);
    free(escaped_id);
    return FALSE;
  }

  snprintf(
    json,
    needed,
    "{\"type\":\"file.data\",\"id\":\"%s\",\"data\":\"%s\"}\n",
    escaped_id,
    encoded
  );

  BOOL ok = websocket_send(connection, json);
  free(json);
  free(encoded);
  free(escaped_id);
  return ok;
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

static void handle_file_read(
  HLConnection *connection,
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

  BYTE buffer[65536];
  BOOL ok = TRUE;
  for (;;) {
    DWORD count = 0;
    if (!ReadFile(file, buffer, sizeof(buffer), &count, NULL)) {
      ok = FALSE;
      break;
    }
    if (!count) break;
    if (!send_file_data(connection, id, buffer, count)) {
      ok = FALSE;
      break;
    }
  }
  CloseHandle(file);

  send_file_result(
    connection,
    id,
    ok ? 0 : 1,
    ok ? NULL : "file read failed"
  );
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
  const char *path_utf8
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
  state->path = path;
  state->temp_path = temp;
  state->connection = connection;
  queue_init(&state->items);

  EnterCriticalSection(&connection->state_lock);
  HLFileWrite *previous = find_write_locked(connection, id);
  if (previous) {
    /* Its worker removes the abandoned temporary file. */
    unlink_write_locked(connection, previous);
    queue_close(&previous->items);
  }
  InterlockedIncrement(&connection->workers);
  HANDLE thread = CreateThread(NULL, 0, file_write_thread, state, 0, NULL);
  if (thread) {
    state->next = connection->writes;
    connection->writes = state;
  } else {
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

static void handle_file_write_data(
  HLConnection *connection,
  const char *id,
  const char *encoded
) {
  DWORD size = 0;
  BYTE *bytes = base64_decode(encoded, &size);
  BOOL invalid = !bytes;
  BOOL failed = FALSE;

  EnterCriticalSection(&connection->state_lock);
  HLFileWrite *state = find_write_locked(connection, id);
  if (state) {
    BOOL queued = bytes ? queue_push(&state->items, HL_ITEM_DATA, bytes, size, 0) : FALSE;
    bytes = NULL;
    if (!queued) {
      failed = TRUE;
      unlink_write_locked(connection, state);
      queue_close(&state->items);
    }
  }
  LeaveCriticalSection(&connection->state_lock);

  free(bytes);
  if (failed) {
    send_file_result(
      connection,
      id,
      1,
      invalid ? "invalid base64 file data" : "out of memory"
    );
  }
}

static void handle_file_write_commit(
  HLConnection *connection,
  const char *id
) {
  BOOL found = FALSE;
  BOOL queued = FALSE;

  EnterCriticalSection(&connection->state_lock);
  HLFileWrite *state = find_write_locked(connection, id);
  if (state) {
    found = TRUE;
    queued = queue_push(&state->items, HL_ITEM_COMMIT, NULL, 0, 0);
    if (!queued) {
      unlink_write_locked(connection, state);
      queue_close(&state->items);
    }
  }
  LeaveCriticalSection(&connection->state_lock);

  if (!queued) {
    send_file_result(
      connection,
      id,
      1,
      found ? "out of memory" : "file write is not open"
    );
  }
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

enum { HL_FILE_READ = 1, HL_FILE_REMOVE = 2 };

typedef struct HLFileTask {
  HLConnection *connection;
  int kind;
  char *id;
  char *path;
} HLFileTask;

static DWORD WINAPI file_task_thread(LPVOID context) {
  HLFileTask *task = (HLFileTask *)context;
  HLConnection *connection = task->connection;
  if (task->kind == HL_FILE_READ) handle_file_read(connection, task->id, task->path);
  else handle_file_remove(connection, task->id, task->path);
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
  HANDLE thread = CreateThread(NULL, 0, file_task_thread, task, 0, NULL);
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
  char *type = json_get_string(json, "type");
  if (!type) return;

  if (strcmp(type, "control.replaced") == 0) {
    InterlockedExchange(&connection->replaced, 1);
    free(type);
    return;
  }

  char *id = json_get_string(json, "id");
  if (!id || !*id) {
    free(type);
    free(id);
    return;
  }

  if (strcmp(type, "stream.open") == 0) {
    EnterCriticalSection(&connection->state_lock);
    BOOL exists = find_stream_locked(connection, id) != NULL;
    LeaveCriticalSection(&connection->state_lock);
    if (!exists && !open_stream(connection, id)) {
      send_stream_error(connection, id, "failed to start cmd.exe");
    }
  } else if (strcmp(type, "stream.data") == 0) {
    char *data = json_get_string(json, "data");
    DWORD size = 0;
    BYTE *bytes = data ? base64_decode(data, &size) : NULL;
    BOOL invalid = !bytes;
    BOOL failed = FALSE;
    free(data);

    EnterCriticalSection(&connection->state_lock);
    HLStream *stream = find_stream_locked(connection, id);
    if (stream && !stream->stopping) {
      BOOL queued = bytes
        ? queue_push(&stream->input, HL_ITEM_DATA, bytes, size, HOSTLINK_MAX_STDIN_BACKLOG)
        : FALSE;
      bytes = NULL;
      if (!queued) {
        failed = TRUE;
        stop_stream_locked(stream);
      }
    }
    LeaveCriticalSection(&connection->state_lock);

    free(bytes);
    if (failed) {
      send_stream_error(
        connection,
        id,
        invalid ? "invalid base64 stream data" : "shell stdin backlog exceeded"
      );
    }
  } else if (strcmp(type, "stream.end") == 0) {
    EnterCriticalSection(&connection->state_lock);
    stop_stream_locked(find_stream_locked(connection, id));
    LeaveCriticalSection(&connection->state_lock);
  } else if (strcmp(type, "file.read") == 0) {
    char *path = json_get_string(json, "path");
    if (path) start_file_task(connection, HL_FILE_READ, id, path);
    else send_file_result(connection, id, 1, "missing file path");
  } else if (strcmp(type, "file.write.open") == 0) {
    char *path = json_get_string(json, "path");
    if (path) handle_file_write_open(connection, id, path);
    else send_file_result(connection, id, 1, "missing file path");
    free(path);
  } else if (strcmp(type, "file.write.data") == 0) {
    char *data = json_get_string(json, "data");
    if (data) handle_file_write_data(connection, id, data);
    else send_file_result(connection, id, 1, "missing file data");
    free(data);
  } else if (strcmp(type, "file.write.commit") == 0) {
    handle_file_write_commit(connection, id);
  } else if (strcmp(type, "file.remove") == 0) {
    char *path = json_get_string(json, "path");
    if (path) start_file_task(connection, HL_FILE_REMOVE, id, path);
    else send_file_result(connection, id, 1, "missing file path");
  }

  free(type);
  free(id);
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
    L"HostLink/1 Windows native",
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
      WINHTTP_NO_ADDITIONAL_HEADERS,
      0,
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

  size_t hello_capacity = strlen(profile) + 128;
  char *hello = (char *)malloc(hello_capacity);
  if (!hello) goto done;
  snprintf(
    hello,
    hello_capacity,
    "HOSTLINK/1 SHELL %s cmd files-v1 single-owner-v1\n",
    profile
  );
  if (!websocket_send(&connection, hello)) {
    free(hello);
    goto done;
  }
  free(hello);
  fprintf(stderr, "HostLink connected as profile %s\n", profile);

  char *pending = NULL;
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
    if (!received) continue;

    if (pending_length + received + 1 > pending_capacity) {
      size_t next = pending_capacity ? pending_capacity * 2 : 131072;
      while (next < pending_length + received + 1) next *= 2;
      char *grown = (char *)realloc(pending, next);
      if (!grown) break;
      pending = grown;
      pending_capacity = next;
    }
    memcpy(pending + pending_length, receive, received);
    pending_length += received;
    pending[pending_length] = 0;

    for (;;) {
      char *newline = pending
        ? (char *)memchr(pending, '\n', pending_length)
        : NULL;
      if (!newline) break;

      size_t line_length = (size_t)(newline - pending);
      char *line = (char *)malloc(line_length + 1);
      if (!line) break;
      memcpy(line, pending, line_length);
      line[line_length] = 0;

      size_t consumed = line_length + 1;
      memmove(pending, pending + consumed, pending_length - consumed);
      pending_length -= consumed;
      pending[pending_length] = 0;

      if (line_length && line[line_length - 1] == '\r') {
        line[line_length - 1] = 0;
      }
      if (*line) handle_message(&connection, line);
      free(line);

      if (InterlockedCompareExchange(&connection.replaced, 0, 0)) break;
    }

    if (pending_length > HOSTLINK_MAX_PENDING) break;
  }

  free(pending);
  result = InterlockedCompareExchange(&connection.replaced, 0, 0) ? 75 : 1;

done:
  close_connection(&connection);
  DeleteCriticalSection(&connection.state_lock);
  DeleteCriticalSection(&connection.send_lock);
  return result;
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
