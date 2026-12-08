/* PLCIOT — lớp chạy SCRIPT LOGIC (Berry) dùng chung cho firmware board và trình chạy testcase trên server (docs/GATEWAY-SCRIPT.md).
 * Một máy ảo mỗi tiến trình, mọi lời gọi từ CÙNG một thread. Script chỉ "đề nghị": host quyết định ghi hay chặn. */
#ifndef PLCIOT_SCRIPT_HOST_H
#define PLCIOT_SCRIPT_HOST_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define SH_KEY_MAX 64
#define SH_SRC_MAX 6000   /* byte — giới hạn bởi gói rpc xuống board */

/* Giới hạn của một thiết bị / giá trị, đặt lúc thêm thiết bị vào board — script KHÔNG vượt được. */
typedef struct sh_field {
  uint8_t writable, local, enabled, has_min, has_max;
  double min, max;
} sh_field;

#define SH_PULSE_MIN_MS 50
#define SH_PULSE_MAX_MS 3600000

/* quality(key) */
#define SH_Q_GOOD 0    /* đọc được, còn mới */
#define SH_Q_STALE 1   /* đã từng đọc được nhưng cũ / mất kết nối */
#define SH_Q_RANGE 2   /* ngoài dải hợp lệ của cảm biến */
#define SH_Q_NEVER 3   /* chưa đọc được lần nào */

/* rises: bộ đếm xung (có thể bị đặt lại từ ngoài); rise_seq, falls: chỉ tăng, dùng phát hiện sườn */
typedef struct sh_di {
  uint32_t rises, rise_seq, falls, state_ms;
} sh_di;

typedef struct sh_do {
  uint32_t wait_ms, state_ms;
  const char *why;   /* mã lý do đề nghị gần nhất bị chặn; NULL / "" = không */
} sh_do;

typedef struct sh_io {
  void *ud;
  int (*di)(void *ud, int ch);                                  /* ch 1..8 → 0/1 */
  int (*get_do)(void *ud, int ch);                              /* trạng thái thật hiện tại */
  void (*set_do)(void *ud, int ch, int on);                     /* đề nghị bật/tắt */
  int (*field)(void *ud, const char *key, sh_field *out);       /* 1 = có trong cấu hình */
  int (*val)(void *ud, const char *key, double *out);           /* 1 = có số liệu mới, 0 = mất số liệu */
  void (*set)(void *ud, const char *key, double v);             /* đề nghị ghi (đã qua kiểm giới hạn) */
  void (*reject)(void *ud, const char *key, double v, const char *why);
  double (*now)(void *ud);                                      /* giây, tăng đều */
  int (*clock)(void *ud, int *hour, int *minute, int *wday);    /* 0 = không có giờ tin được; wday 1 = thứ Hai */
  int (*online)(void *ud);
  void (*log)(void *ud, const char *msg);
  void (*di_info)(void *ud, int ch, sh_di *out);
  void (*do_info)(void *ud, int ch, sh_do *out);
  void (*do_pulse)(void *ud, int ch, uint32_t ms);              /* đề nghị bật rồi tự tắt sau ms */
  int (*do_ok)(void *ud);                                       /* chip đầu ra còn trả lời */
  int (*quality)(void *ud, const char *key, double *age_s);     /* SH_Q_*; age_s = -1 khi chưa đọc được lần nào */
} sh_io;

typedef struct sh_limits {
  size_t mem_cap;          /* byte */
  uint32_t max_beats;      /* mỗi lượt chạy: số nhịp 1024 lệnh máy ảo */
} sh_limits;

/* nullptr = dùng malloc/free; firmware đặt cấp phát PSRAM. Gọi trước sh_load, khi chưa có máy ảo. */
void sh_set_allocator(void *(*alloc_fn)(size_t), void (*free_fn)(void *));

/* "" nếu ghi được, còn lại mã lỗi: unknown_key | read_only | local_io | device_paused | value_out_of_range */
const char *sh_limit_check(int found, const sh_field *f, double v);

/* Biên dịch + chạy phần đầu script (khai báo biến, def loop). 0 = ok, -1 = lỗi (err có mô tả). */
int sh_load(const char *src, size_t len, const sh_io *io, const sh_limits *lim, char *err, size_t errn);
/* Gọi loop() một lần. Lỗi → máy ảo bị huỷ, trả -1. */
int sh_tick(char *err, size_t errn);
void sh_close(void);
int sh_loaded(void);
size_t sh_mem_used(void);
size_t sh_mem_peak(void);

void *sh_mem_malloc(size_t n);
void sh_mem_free(void *p);
void *sh_mem_realloc(void *p, size_t n);
void sh_write(const char *buf, size_t len);   /* print() của Berry */

#ifdef __cplusplus
}
#endif
#endif
