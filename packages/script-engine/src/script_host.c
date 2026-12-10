/* PLCIOT — xem script_host.h.
 * Script bị cắt khi chạy quá số lệnh: longjmp ra khỏi máy ảo rồi giải phóng MỌI khối đã cấp (không dùng exception của Berry —
 * script có thể bắt bằng try/except). Vì vậy mọi cấp phát của Berry đi qua danh sách liên kết ở đây. */
#include "script_host.h"
#include "berry.h"

#include <math.h>
#include <setjmp.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef union block {
  struct {
    union block *prev, *next;
    size_t size;
  } h;
  /* cppcheck-suppress unusedStructMember ; chỉ để căn lề khối nhớ theo double — không đọc */
  double align_d[2];
  /* cppcheck-suppress unusedStructMember ; chỉ để căn lề khối nhớ theo long long — không đọc */
  long long align_l[2];
} block;

static void *(*s_alloc)(size_t) = NULL;
static void (*s_free)(void *) = NULL;
static block *s_head = NULL;
static size_t s_used = 0, s_peak = 0, s_cap = 0;

static bvm *s_vm = NULL;
static sh_io s_io;
static sh_limits s_lim;
static uint32_t s_beats = 0;
static jmp_buf s_kill;
static int s_armed = 0;
/* flawfinder: ignore — bộ đệm dòng in; chỉ ghi khi s_line_n < sizeof(s_line) - 1 (xả trước khi đầy, xem sh_print) */
static char s_line[160];
static size_t s_line_n = 0;
/* sườn DI "từ lượt loop() trước": chụp bộ đếm trước mỗi lượt, trong một lượt giá trị không đổi */
static uint32_t s_rise_seen[8], s_fall_seen[8];
static uint8_t s_rose = 0, s_fell = 0;

void sh_set_allocator(void *(*alloc_fn)(size_t), void (*free_fn)(void *)) {
  s_alloc = alloc_fn;
  s_free = free_fn;
}

void *sh_mem_malloc(size_t n) {
  block *b = NULL;
  if (n > s_cap || s_used > s_cap - n) { return NULL;
}
  b = (block *)(s_alloc ? s_alloc(sizeof(block) + n) : malloc(sizeof(block) + n));
  if (!b) { return NULL;
}
  b->h.size = n;
  b->h.prev = NULL;
  b->h.next = s_head;
  if (s_head) { s_head->h.prev = b;
}
  s_head = b;
  s_used += n;
  if (s_used > s_peak) { s_peak = s_used;
}
  return b + 1;
}

static void raw_free(void *p) {
  if (s_free) { s_free(p);
  } else { free(p);
}
}

void sh_mem_free(void *p) {
  block *b = NULL;
  if (!p) { return;
}
  b = (block *)p - 1;
  if (b->h.prev) { b->h.prev->h.next = b->h.next;
  } else { s_head = b->h.next;
}
  if (b->h.next) { b->h.next->h.prev = b->h.prev;
}
  s_used -= b->h.size;
  raw_free(b);
}

void *sh_mem_realloc(void *p, size_t n) {
  void *q = NULL;
  size_t old = 0;
  if (!p) { return sh_mem_malloc(n);
}
  if (!n) {
    sh_mem_free(p);
    return NULL;
  }
  old = ((block *)p - 1)->h.size;
  q = sh_mem_malloc(n);
  if (!q) { return NULL;
}
  /* flawfinder: ignore — chép min(old, n) byte: vừa khối cũ lẫn khối mới (q cấp đúng n byte) */
  memcpy(q, p, old < n ? old : n);
  sh_mem_free(p);
  return q;
}

static void free_all(void) {
  while (s_head) {
    block *b = s_head;
    s_head = b->h.next;
    raw_free(b);
  }
  s_used = 0;
}

size_t sh_mem_used(void) { return s_used; }
size_t sh_mem_peak(void) { return s_peak; }
int sh_loaded(void) { return s_vm != NULL; }

/* print(): gom thành dòng rồi đưa vào log của host */
void sh_write(const char *buf, size_t len) {
  size_t i = 0;
  for (i = 0; i < len; i++) {
    if (buf[i] == '\n' || s_line_n >= sizeof(s_line) - 1) {
      s_line[s_line_n] = 0;
      if (s_line_n && s_io.log) { s_io.log(s_io.ud, s_line);
}
      s_line_n = 0;
      if (buf[i] == '\n') { continue;
}
    }
    s_line[s_line_n++] = buf[i];
  }
}

const char *sh_limit_check(int found, const sh_field *f, double v) {
  if (!found) { return "unknown_key";
}
  if (!f->writable) { return "read_only";
}
  if (f->local) { return "local_io";
}
  if (!f->enabled) { return "device_paused";
}
  if (isnan(v) || isinf(v) || (f->has_min && v < f->min) || (f->has_max && v > f->max)) { return "value_out_of_range";
}
  return "";
}

/* ------------------------------------------------------------ hàm script gọi được */
static int arg_channel(bvm *vm) {
  int ch = 0;
  if (be_top(vm) < 1 || !be_isint(vm, 1)) { be_raise(vm, "type_error", "cần số chân 1..8");
}
  ch = (int)be_toint(vm, 1);
  if (ch < 1 || ch > 8) { be_raise(vm, "value_error", "chân phải từ 1 đến 8");
}
  return ch;
}

static int n_di(bvm *vm) {
  int ch = arg_channel(vm);
  be_pushbool(vm, s_io.di(s_io.ud, ch) != 0);
  be_return(vm);
}

static int n_get_do(bvm *vm) {
  int ch = arg_channel(vm);
  be_pushbool(vm, s_io.get_do(s_io.ud, ch) != 0);
  be_return(vm);
}

static int truth(bvm *vm, int index) {
  if (be_isbool(vm, index)) { return be_tobool(vm, index) != 0;
}
  if (be_isnumber(vm, index)) { return be_toreal(vm, index) != 0;
}
  be_raise(vm, "type_error", "cần true/false hoặc 1/0");
  return 0;
}

static int n_set_do(bvm *vm) {
  int ch = arg_channel(vm);
  if (be_top(vm) < 2) { be_raise(vm, "type_error", "set_do(chân, true/false)");
}
  s_io.set_do(s_io.ud, ch, truth(vm, 2));
  be_return_nil(vm);
}

static const char *arg_key(bvm *vm) {
  const char *k = NULL;
  if (be_top(vm) < 1 || !be_isstring(vm, 1)) { be_raise(vm, "type_error", "cần tên \"thiết_bị.giá_trị\"");
}
  k = be_tostring(vm, 1);
  if (strnlen(k, SH_KEY_MAX) >= SH_KEY_MAX) { be_raise(vm, "value_error", "tên quá dài");   /* strnlen: không đọc quá SH_KEY_MAX */
}
  return k;
}

static void raise_key(bvm *vm, const char *what, const char *key) {
  /* flawfinder: ignore — chỉ ghi qua snprintf(…, sizeof(msg)) */
  char msg[SH_KEY_MAX + 96];
  (void)snprintf(msg, sizeof(msg), "%s: %s", key, what);
  be_raise(vm, "value_error", msg);
}

static int n_val(bvm *vm) {
  const char *k = arg_key(vm);
  sh_field f;
  double v = 0;
  memset(&f, 0, sizeof(f));
  if (!s_io.field(s_io.ud, k, &f)) { raise_key(vm, "không có trong cấu hình board", k);
}
  if (!s_io.val(s_io.ud, k, &v)) { be_return_nil(vm);
}
  be_pushreal(vm, (breal)v);
  be_return(vm);
}

static int n_set(bvm *vm) {
  const char *k = arg_key(vm);
  const char *why = NULL;
  sh_field f;
  double v = NAN;
  int found = 0;
  if (be_top(vm) < 2 || !(be_isnumber(vm, 2) || be_isbool(vm, 2))) { be_raise(vm, "type_error", "set(tên, số)");
}
  v = be_isbool(vm, 2) ? (be_tobool(vm, 2) ? 1.0 : 0.0) : (double)be_toreal(vm, 2);
  memset(&f, 0, sizeof(f));
  found = s_io.field(s_io.ud, k, &f);
  why = sh_limit_check(found, &f, v);
  if (!strcmp(why, "unknown_key")) { raise_key(vm, "không có trong cấu hình board", k);
}
  if (!strcmp(why, "read_only")) { raise_key(vm, "chỉ đọc, không ghi được", k);
}
  if (!strcmp(why, "local_io")) { raise_key(vm, "chân trên board: dùng set_do(chân, …)", k);
}
  if (why[0]) {
    s_io.reject(s_io.ud, k, v, why);
    be_pushbool(vm, bfalse);
    be_return(vm);
  }
  s_io.set(s_io.ud, k, v);
  be_pushbool(vm, btrue);
  be_return(vm);
}

static int n_now(bvm *vm) {
  be_pushint(vm, (bint)s_io.now(s_io.ud));
  be_return(vm);
}

static int clock_part(bvm *vm, int which) {
  int h = 0, m = 0, w = 0;
  if (!s_io.clock(s_io.ud, &h, &m, &w)) { be_return_nil(vm);
}
  be_pushint(vm, which == 0 ? h : which == 1 ? m : w);
  be_return(vm);
}
static int n_hour(bvm *vm) { return clock_part(vm, 0); }
static int n_minute(bvm *vm) { return clock_part(vm, 1); }
static int n_weekday(bvm *vm) { return clock_part(vm, 2); }

static int n_online(bvm *vm) {
  be_pushbool(vm, s_io.online(s_io.ud) != 0);
  be_return(vm);
}

static int n_log(bvm *vm) {
  if (be_top(vm) >= 1) {
    const char *s = be_tostring(vm, 1);
    s_io.log(s_io.ud, s);
  }
  be_return_nil(vm);
}

static sh_di di_stats(int ch) {
  sh_di d;
  memset(&d, 0, sizeof(d));
  s_io.di_info(s_io.ud, ch, &d);
  return d;
}

static sh_do do_stats(int ch) {
  sh_do d;
  memset(&d, 0, sizeof(d));
  s_io.do_info(s_io.ud, ch, &d);
  return d;
}

static void edges_scan(void) {
  int i = 0;
  s_rose = s_fell = 0;
  for (i = 0; i < 8; i++) {
    const sh_di d = di_stats(i + 1);
    if (d.rise_seq != s_rise_seen[i]) { s_rose = (uint8_t)(s_rose | (1u << i));
}
    if (d.falls != s_fall_seen[i]) { s_fell = (uint8_t)(s_fell | (1u << i));
}
    s_rise_seen[i] = d.rise_seq;
    s_fall_seen[i] = d.falls;
  }
}

static int push_count(bvm *vm, uint32_t v) {
  be_pushint(vm, (bint)v);
  be_return(vm);
}
static int n_di_rises(bvm *vm) { return push_count(vm, di_stats(arg_channel(vm)).rises); }
static int n_di_falls(bvm *vm) { return push_count(vm, di_stats(arg_channel(vm)).falls); }
static int n_di_ms(bvm *vm) { return push_count(vm, di_stats(arg_channel(vm)).state_ms); }
static int n_di_rose(bvm *vm) {
  const int ch = arg_channel(vm);
  be_pushbool(vm, (s_rose >> (ch - 1)) & 1);
  be_return(vm);
}
static int n_di_fell(bvm *vm) {
  const int ch = arg_channel(vm);
  be_pushbool(vm, (s_fell >> (ch - 1)) & 1);
  be_return(vm);
}
static int n_do_wait_ms(bvm *vm) { return push_count(vm, do_stats(arg_channel(vm)).wait_ms); }
static int n_do_ms(bvm *vm) { return push_count(vm, do_stats(arg_channel(vm)).state_ms); }
static int n_do_why(bvm *vm) {
  const sh_do d = do_stats(arg_channel(vm));
  if (!d.why || !d.why[0]) { be_return_nil(vm);
}
  be_pushstring(vm, d.why);
  be_return(vm);
}

static int n_do_pulse(bvm *vm) {
  const int ch = arg_channel(vm);
  double ms = NAN;
  if (be_top(vm) < 2 || !be_isnumber(vm, 2)) { be_raise(vm, "type_error", "do_pulse(chân, mili giây)");
}
  ms = (double)be_toreal(vm, 2);
  if (!(ms >= SH_PULSE_MIN_MS && ms <= SH_PULSE_MAX_MS)) { be_raise(vm, "value_error", "xung từ 50 đến 3600000 mili giây");
}
  s_io.do_pulse(s_io.ud, ch, (uint32_t)ms);
  be_return_nil(vm);
}

static int n_do_ok(bvm *vm) {
  be_pushbool(vm, s_io.do_ok(s_io.ud) != 0);
  be_return(vm);
}

static int read_quality(bvm *vm, double *age_s) {
  const char *k = arg_key(vm);
  sh_field f;
  memset(&f, 0, sizeof(f));
  if (!s_io.field(s_io.ud, k, &f)) { raise_key(vm, "không có trong cấu hình board", k);
}
  return s_io.quality(s_io.ud, k, age_s);
}

static int n_age(bvm *vm) {
  double age = -1;
  read_quality(vm, &age);
  if (age < 0) { be_return_nil(vm);
}
  be_pushreal(vm, (breal)age);
  be_return(vm);
}

static int n_quality(bvm *vm) {
  static const char *const names[] = {"good", "stale", "range", "never"};
  double age = -1;
  const int q = read_quality(vm, &age);
  be_pushstring(vm, names[q >= SH_Q_GOOD && q <= SH_Q_NEVER ? q : SH_Q_NEVER]);
  be_return(vm);
}

static int n_now_ms(bvm *vm) {
  be_pushint(vm, (bint)(s_io.now(s_io.ud) * 1000.0 + 0.5));
  be_return(vm);
}

/* ------------------------------------------------------------ vòng đời */
static void heartbeat(bvm *vm, int event, ...) {
  (void)vm;
  if (event != BE_OBS_VM_HEARTBEAT || !s_armed) { return;
}
  if (++s_beats > s_lim.max_beats) { longjmp(s_kill, 1);
}
}

static void drop(void) {
  s_vm = NULL;
  s_armed = 0;
  s_line_n = 0;
  free_all();   /* không gọi be_vm_delete: máy ảo có thể đang dở dang */
}

static void put_error(int rc, char *err, size_t errn) {
  if (rc == BE_MALLOC_FAIL) {
    (void)snprintf(err, errn, "memory_error: script dùng quá bộ nhớ cho phép");
    return;
  }
  const char *type = be_top(s_vm) >= 2 && be_isstring(s_vm, -2) ? be_tostring(s_vm, -2) : "error";
  const char *msg = be_top(s_vm) >= 1 && be_isstring(s_vm, -1) ? be_tostring(s_vm, -1) : "";
  (void)snprintf(err, errn, "%s: %s", type, msg);
}

static void reg(const char *name, bntvfunc fn) { be_regfunc(s_vm, name, fn); }

int sh_load(const char *src, size_t len, const sh_io *io, const sh_limits *lim, char *err, size_t errn) {
  int rc = 0;
  sh_close();
  if (len > SH_SRC_MAX) {
    (void)snprintf(err, errn, "script dài quá %d byte", SH_SRC_MAX);
    return -1;
  }
  s_io = *io;
  s_lim = *lim;
  s_cap = lim->mem_cap;
  s_peak = 0;
  s_beats = 0;
  if (setjmp(s_kill)) {
    drop();
    (void)snprintf(err, errn, "timeout_error: phần đầu script chạy quá lâu (lặp vô tận?)");
    return -1;
  }
  s_vm = be_vm_new();
  if (!s_vm) {
    drop();
    (void)snprintf(err, errn, "memory_error: không đủ bộ nhớ");
    return -1;
  }
  be_set_obs_hook(s_vm, heartbeat);
  reg("di", n_di);
  reg("get_do", n_get_do);
  reg("set_do", n_set_do);
  reg("val", n_val);
  reg("set", n_set);
  reg("now", n_now);
  reg("hour", n_hour);
  reg("minute", n_minute);
  reg("weekday", n_weekday);
  reg("online", n_online);
  reg("log", n_log);
  reg("di_rises", n_di_rises);
  reg("di_falls", n_di_falls);
  reg("di_rose", n_di_rose);
  reg("di_fell", n_di_fell);
  reg("di_ms", n_di_ms);
  reg("do_why", n_do_why);
  reg("do_wait_ms", n_do_wait_ms);
  reg("do_ms", n_do_ms);
  reg("do_pulse", n_do_pulse);
  reg("do_ok", n_do_ok);
  reg("age", n_age);
  reg("quality", n_quality);
  reg("now_ms", n_now_ms);
  edges_scan();   /* mốc: sườn trước khi nạp script không tính */
  s_rose = s_fell = 0;
  s_armed = 1;
  rc = be_loadbuffer(s_vm, "script", src, len);
  if (!rc) { rc = be_pcall(s_vm, 0);
}
  if (rc) {
    put_error(rc, err, errn);
    drop();
    return -1;
  }
  be_pop(s_vm, be_top(s_vm));
  if (!be_getglobal(s_vm, "loop") || !be_isfunction(s_vm, -1)) {
    (void)snprintf(err, errn, "script phải có hàm: def loop() … end");
    drop();
    return -1;
  }
  be_pop(s_vm, be_top(s_vm));
  s_armed = 0;
  return 0;
}

int sh_tick(char *err, size_t errn) {
  int rc = 0;
  if (!s_vm) {
    (void)snprintf(err, errn, "chưa nạp script");
    return -1;
  }
  s_beats = 0;
  edges_scan();
  if (setjmp(s_kill)) {
    drop();
    (void)snprintf(err, errn, "timeout_error: loop() chạy quá lâu (lặp vô tận?)");
    return -1;
  }
  s_armed = 1;
  be_getglobal(s_vm, "loop");
  rc = be_pcall(s_vm, 0);
  if (rc) {
    put_error(rc, err, errn);
    drop();
    return -1;
  }
  be_pop(s_vm, be_top(s_vm));
  s_armed = 0;
  return 0;
}

void sh_close(void) { drop(); }
