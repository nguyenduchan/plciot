/* Trình chạy TESTCASE script logic trên server (cùng máy ảo + lớp kiểm giới hạn với firmware).
 * stdin: lệnh theo dòng (server tạo từ testcase người dùng viết — cloud/app/src/logicScripts.js); stdout: một dòng JSON.
 *   SRC <n>\n<n byte>      FIELD key writable local enabled hasMin min hasMax max
 *   TEST <tên>             DI n v · VAL key v|lost|bad · ONLINE v · CLOCK h m wday | CLOCK lost
 *   WAIT giây              EXPECT_DO n v · EXPECT_VAL key v · EXPECT_REJECT key
 *   FUZZ lượt seed         END
 */
#include "script_host.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_FIELDS 256
#define TICK_S 0.5
#define MEM_CAP (192 * 1024)
#define MAX_BEATS 200

typedef struct {
  char key[SH_KEY_MAX];
  sh_field f;
  int has_val, has_written, rejected;
  int bad, ever;      /* ngoài dải hợp lệ; đã từng có số liệu */
  double val, written, seen_at;
} field_t;

static field_t s_fields[MAX_FIELDS];
static int s_nfields = 0;
static char s_src[SH_SRC_MAX + 1];
static size_t s_len = 0;

static unsigned s_rises[9], s_falls[9];
static double s_di_at[9], s_do_at[9], s_pulse_end[9];   /* s_pulse_end = 0: không có xung */
static const char *s_do_why[9];
static int s_di[9], s_do[9], s_online = 1, s_clock = 1, s_h = 12, s_m = 0, s_wd = 1;
static double s_now = 0, s_clock_acc = 0;
static char s_logs[4096], s_fails[4096], s_reject_note[256];
static int s_rejects = 0, s_unexpected_reject = 0;

static void json_str(const char *s) {
  putchar('"');
  for (; *s; s++) {
    unsigned char c = (unsigned char)*s;
    if (c == '"' || c == '\\') printf("\\%c", c);
    else if (c == '\n') printf("\\n");
    else if (c < 32) printf(" ");
    else putchar(c);
  }
  putchar('"');
}

static void append(char *buf, size_t n, const char *line) {
  size_t u = strlen(buf);
  if (u + strlen(line) + 2 < n) {
    strcat(buf, line);
    strcat(buf, "\n");
  }
}

static field_t *find(const char *key) {
  int i;
  for (i = 0; i < s_nfields; i++)
    if (!strcmp(s_fields[i].key, key)) return &s_fields[i];
  return NULL;
}

static int io_di(void *ud, int ch) { (void)ud; return s_di[ch]; }
static int io_get_do(void *ud, int ch) { (void)ud; return s_do[ch]; }
static void put_do(int ch, int on) {
  if (s_do[ch] != on) {
    char b[80];
    snprintf(b, sizeof b, "[%.1fs] DO%d = %d", s_now, ch, on);
    append(s_logs, sizeof s_logs, b);
    s_do_at[ch] = s_now;
  }
  s_do[ch] = on;
}
static void io_set_do(void *ud, int ch, int on) {
  (void)ud;
  s_pulse_end[ch] = 0;
  s_do_why[ch] = NULL;
  put_do(ch, on);
}
static void io_do_pulse(void *ud, int ch, uint32_t ms) {
  (void)ud;
  if (s_do[ch]) {   /* như board: chỉ phát xung từ trạng thái tắt */
    s_do_why[ch] = "busy";
    return;
  }
  s_do_why[ch] = NULL;
  put_do(ch, 1);
  s_pulse_end[ch] = s_now + ms / 1000.0;
}
static void set_di(int ch, int on) {
  if (s_di[ch] == on) return;
  if (on) s_rises[ch]++;
  else s_falls[ch]++;
  s_di[ch] = on;
  s_di_at[ch] = s_now;
}
static void io_di_info(void *ud, int ch, sh_di *out) {
  (void)ud;
  out->rises = out->rise_seq = s_rises[ch];
  out->falls = s_falls[ch];
  out->state_ms = (uint32_t)((s_now - s_di_at[ch]) * 1000.0 + 0.5);
}
static void io_do_info(void *ud, int ch, sh_do *out) {
  (void)ud;
  out->wait_ms = 0;
  out->state_ms = (uint32_t)((s_now - s_do_at[ch]) * 1000.0 + 0.5);
  out->why = s_do_why[ch];
}
static int io_do_ok(void *ud) { (void)ud; return 1; }
static int io_field(void *ud, const char *key, sh_field *out) {
  field_t *f = find(key);
  (void)ud;
  if (!f) return 0;
  *out = f->f;
  return 1;
}
static int io_quality(void *ud, const char *key, double *age_s) {
  field_t *f = find(key);
  (void)ud;
  if (!f || !f->ever) {
    *age_s = -1;
    return SH_Q_NEVER;
  }
  *age_s = s_now - f->seen_at;
  if (f->bad) return SH_Q_RANGE;
  return f->has_val ? SH_Q_GOOD : SH_Q_STALE;
}
static int io_val(void *ud, const char *key, double *out) {
  field_t *f = find(key);
  (void)ud;
  if (!f || !f->has_val) return 0;
  *out = f->val;
  return 1;
}
static void io_set(void *ud, const char *key, double v) {
  field_t *f = find(key);
  (void)ud;
  if (!f) return;
  if (!f->has_written || f->written != v) {
    char b[160];
    snprintf(b, sizeof b, "[%.1fs] %s = %g", s_now, key, v);
    append(s_logs, sizeof s_logs, b);
  }
  f->has_written = 1;
  f->written = v;
}
static void io_reject(void *ud, const char *key, double v, const char *why) {
  field_t *f = find(key);
  char b[200];
  (void)ud;
  s_rejects++;
  snprintf(b, sizeof b, "%s = %g bị chặn: %s", key, v, why);
  if (!s_reject_note[0]) snprintf(s_reject_note, sizeof s_reject_note, "%s", b);
  if (f) {
    if (!f->rejected) append(s_logs, sizeof s_logs, b);
    f->rejected = 1;
  }
}
static double io_now(void *ud) { (void)ud; return s_now; }
static int io_clock(void *ud, int *h, int *m, int *w) {
  (void)ud;
  if (!s_clock) return 0;
  *h = s_h;
  *m = s_m;
  *w = s_wd;
  return 1;
}
static int io_online(void *ud) { (void)ud; return s_online; }
static void io_log(void *ud, const char *msg) {
  char b[200];
  (void)ud;
  snprintf(b, sizeof b, "[%.1fs] %s", s_now, msg);
  append(s_logs, sizeof s_logs, b);
}

static const sh_io IO = {NULL,       io_di,      io_get_do,   io_set_do, io_field, io_val,
                         io_set,     io_reject,  io_now,      io_clock,  io_online, io_log,
                         io_di_info, io_do_info, io_do_pulse, io_do_ok,  io_quality};
static const sh_limits LIM = {MEM_CAP, MAX_BEATS};

static void reset_world(void) {
  int i;
  memset(s_di, 0, sizeof s_di);
  memset(s_do, 0, sizeof s_do);
  for (i = 0; i < 9; i++) {
    s_rises[i] = s_falls[i] = 0;
    s_di_at[i] = s_do_at[i] = s_pulse_end[i] = 0;
    s_do_why[i] = NULL;
  }
  s_online = 1;
  s_clock = 1;
  s_h = 12;
  s_m = 0;
  s_wd = 1;
  s_now = 0;
  s_clock_acc = 0;
  s_logs[0] = s_fails[0] = s_reject_note[0] = 0;
  s_rejects = s_unexpected_reject = 0;
  for (i = 0; i < s_nfields; i++) {
    s_fields[i].has_val = s_fields[i].has_written = s_fields[i].rejected = s_fields[i].bad = s_fields[i].ever = 0;
    s_fields[i].seen_at = 0;
  }
}

/* đồng hồ trong test chạy theo WAIT */
/* số liệu đang có (kể cả ngoài dải) = vừa đọc */
static void touch(field_t *f) {
  if (f->has_val || f->bad) {
    f->ever = 1;
    f->seen_at = s_now;
  }
}

static void advance(void) {
  int i;
  s_now += TICK_S;
  for (i = 1; i <= 8; i++) {
    if (s_pulse_end[i] > 0 && s_now >= s_pulse_end[i] - 1e-9) {
      s_pulse_end[i] = 0;
      put_do(i, 0);
    }
  }
  for (i = 0; i < s_nfields; i++) touch(&s_fields[i]);
  s_clock_acc += TICK_S;
  while (s_clock_acc >= 60) {
    s_clock_acc -= 60;
    if (++s_m >= 60) {
      s_m = 0;
      if (++s_h >= 24) {
        s_h = 0;
        s_wd = s_wd % 7 + 1;
      }
    }
  }
}

static int s_dead = 0;
static char s_err[256];

static void tick(void) {
  if (s_dead) return;
  if (sh_tick(s_err, sizeof s_err)) {
    s_dead = 1;
    append(s_fails, sizeof s_fails, s_err);
  }
  advance();
}

static void start_test(void) {
  reset_world();
  s_dead = 0;
  if (sh_load(s_src, s_len, &IO, &LIM, s_err, sizeof s_err)) {
    s_dead = 1;
    append(s_fails, sizeof s_fails, s_err);
  }
}

static int s_all_ok = 1, s_ntests = 0;
static char s_name[160];
static int s_in_test = 0;
static size_t s_peak = 0;

static void end_test(void) {
  int i, ok;
  if (!s_in_test) return;
  for (i = 0; i < s_nfields; i++)
    if (s_fields[i].rejected == 1) s_unexpected_reject = 1;
  if (s_unexpected_reject) append(s_fails, sizeof s_fails, s_reject_note);
  ok = !s_fails[0];
  if (!ok) s_all_ok = 0;
  if (sh_mem_peak() > s_peak) s_peak = sh_mem_peak();
  printf("%s{\"name\":", s_ntests++ ? "," : "");
  json_str(s_name);
  printf(",\"ok\":%s,\"fails\":", ok ? "true" : "false");
  json_str(s_fails);
  printf(",\"log\":");
  json_str(s_logs);
  printf("}");
  sh_close();
  s_in_test = 0;
}

static double rnd(unsigned *seed) {
  *seed = *seed * 1103515245u + 12345u;
  return (double)((*seed >> 8) & 0xFFFF) / 65535.0;
}

static void fuzz(int ticks, unsigned seed) {
  int t, i;
  snprintf(s_name, sizeof s_name, "Quét ngẫu nhiên %d lượt (đầu vào bất kỳ, mất số liệu, mất mạng)", ticks);
  s_in_test = 1;
  start_test();
  for (t = 0; t < ticks && !s_dead; t++) {
    if (t % 4 == 0) {
      for (i = 1; i <= 8; i++) set_di(i, rnd(&seed) > 0.5);
      s_online = rnd(&seed) > 0.3;
      s_clock = rnd(&seed) > 0.1;
      s_h = (int)(rnd(&seed) * 23.99);
      s_m = (int)(rnd(&seed) * 59.99);
      s_wd = 1 + (int)(rnd(&seed) * 6.99);
      for (i = 0; i < s_nfields; i++) {
        field_t *f = &s_fields[i];
        double lo = f->f.has_min ? f->f.min : -100, hi = f->f.has_max ? f->f.max : 1000;
        double span = hi - lo;
        f->has_val = rnd(&seed) > 0.15;
        f->val = lo - span * 0.2 + rnd(&seed) * span * 1.4;
        if (rnd(&seed) < 0.2) f->val = rnd(&seed) > 0.5 ? 1 : 0;
        touch(f);
      }
    }
    tick();
  }
  /* trong lượt quét, lệnh bị chặn chỉ là cảnh báo: board cũng sẽ chặn như vậy */
  if (s_reject_note[0]) {
    char b[300];
    snprintf(b, sizeof b, "CẢNH BÁO: có %d lần ghi bị giới hạn chặn, ví dụ %s", s_rejects, s_reject_note);
    s_logs[0] = 0;
    append(s_logs, sizeof s_logs, b);
  } else {
    s_logs[0] = 0;
  }
  for (i = 0; i < s_nfields; i++) s_fields[i].rejected = 0;
  s_unexpected_reject = 0;
  end_test();
}

int main(void) {
  static char line[512];
  char load_err[256] = "";

  printf("{\"tests\":[");
  while (fgets(line, sizeof line, stdin)) {
    char cmd[24] = "", a[SH_KEY_MAX] = "", b[32] = "";
    line[strcspn(line, "\r\n")] = 0;
    sscanf(line, "%23s %63s %31s", cmd, a, b);
    if (!strcmp(cmd, "SRC")) {
      s_len = (size_t)strtoul(a, NULL, 10);
      if (s_len > SH_SRC_MAX || fread(s_src, 1, s_len, stdin) != s_len) {
        snprintf(load_err, sizeof load_err, "script dài quá %d byte", SH_SRC_MAX);
        break;
      }
      s_src[s_len] = 0;
    } else if (!strcmp(cmd, "FIELD")) {
      if (s_nfields < MAX_FIELDS) {
        field_t *f = &s_fields[s_nfields];
        int w, l, en, hn, hx;
        double mn, mx;
        if (sscanf(line, "%*s %63s %d %d %d %d %lf %d %lf", f->key, &w, &l, &en, &hn, &mn, &hx, &mx) == 8) {
          f->f.writable = (uint8_t)w;
          f->f.local = (uint8_t)l;
          f->f.enabled = (uint8_t)en;
          f->f.has_min = (uint8_t)hn;
          f->f.min = mn;
          f->f.has_max = (uint8_t)hx;
          f->f.max = mx;
          s_nfields++;
        }
      }
    } else if (!strcmp(cmd, "LOAD")) {
      /* kiểm biên dịch trước mọi testcase */
      reset_world();
      if (sh_load(s_src, s_len, &IO, &LIM, load_err, sizeof load_err)) break;
      if (sh_mem_peak() > s_peak) s_peak = sh_mem_peak();
      sh_close();
    } else if (!strcmp(cmd, "TEST")) {
      end_test();
      snprintf(s_name, sizeof s_name, "%s", strlen(line) > 5 ? line + 5 : "test");
      s_in_test = 1;
      start_test();
    } else if (!strcmp(cmd, "DI")) {
      int n = atoi(a);
      if (n >= 1 && n <= 8) set_di(n, atoi(b) != 0);
    } else if (!strcmp(cmd, "VAL")) {
      field_t *f = find(a);
      if (f) {
        f->bad = !strcmp(b, "bad");
        f->has_val = !f->bad && strcmp(b, "lost") != 0;
        if (f->has_val) f->val = strtod(b, NULL);
        touch(f);
      }
    } else if (!strcmp(cmd, "ONLINE")) {
      s_online = atoi(a) != 0;
    } else if (!strcmp(cmd, "CLOCK")) {
      if (!strcmp(a, "lost")) s_clock = 0;
      else {
        int w = 1;
        s_clock = 1;
        sscanf(line, "%*s %d %d %d", &s_h, &s_m, &w);
        s_wd = w;
        s_clock_acc = 0;
      }
    } else if (!strcmp(cmd, "WAIT")) {
      long n = (long)ceil(strtod(a, NULL) / TICK_S);
      while (n-- > 0 && !s_dead) tick();
    } else if (!strcmp(cmd, "EXPECT_DO")) {
      int n = atoi(a), want = atoi(b) != 0;
      if (!s_dead && n >= 1 && n <= 8 && s_do[n] != want) {
        char m[120];
        snprintf(m, sizeof m, "giây %.1f: DO%d phải %s nhưng đang %s", s_now, n, want ? "BẬT" : "TẮT", s_do[n] ? "BẬT" : "TẮT");
        append(s_fails, sizeof s_fails, m);
      }
    } else if (!strcmp(cmd, "EXPECT_VAL")) {
      field_t *f = find(a);
      double want = strtod(b, NULL);
      if (!s_dead && (!f || !f->has_written || fabs(f->written - want) > 1e-6)) {
        char m[200];
        if (f && f->has_written) snprintf(m, sizeof m, "giây %.1f: %s phải được ghi %g nhưng là %g", s_now, a, want, f->written);
        else snprintf(m, sizeof m, "giây %.1f: %s phải được ghi %g nhưng chưa ghi lần nào", s_now, a, want);
        append(s_fails, sizeof s_fails, m);
      }
    } else if (!strcmp(cmd, "EXPECT_REJECT")) {
      field_t *f = find(a);
      if (!f || !f->rejected) {
        char m[160];
        snprintf(m, sizeof m, "giây %.1f: mong đợi lệnh ghi %s bị chặn nhưng không có", s_now, a);
        append(s_fails, sizeof s_fails, m);
      } else {
        f->rejected = 2;
        s_reject_note[0] = 0;
      }
    } else if (!strcmp(cmd, "FUZZ")) {
      end_test();
      fuzz(atoi(a), (unsigned)strtoul(b, NULL, 10));
    } else if (!strcmp(cmd, "END")) {
      break;
    }
  }
  end_test();
  printf("],\"ok\":%s,\"compile\":", s_all_ok && !load_err[0] ? "true" : "false");
  json_str(load_err);
  printf(",\"memPeak\":%u}\n", (unsigned)s_peak);
  return 0;
}
