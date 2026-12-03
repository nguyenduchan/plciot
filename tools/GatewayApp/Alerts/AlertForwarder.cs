using System.Collections.Concurrent;
using System.Text.Json;

namespace GatewayApp;

/// <summary>
/// Cảnh báo của gateway → máy chủ gọi điện / nhắn tin: ghép người nhận (lưu tại máy) vào sự kiện rồi gửi qua HTTPS ký khoá máy.
/// Mất mạng: thử lại tối đa 15 phút (máy chủ cũng bỏ sự kiện cũ hơn). Mã sự kiện giữ nguyên giữa các lần thử nên không gọi đôi.
/// </summary>
sealed class AlertForwarder
{
    public const long KeepMs = 15 * 60_000;
    const int MaxQueue = 50;

    sealed record Item(string Payload, long At, string Key);

    readonly Func<NotifySettings> _settings;
    readonly Action _save;
    readonly Func<string, string, Task> _send;      // (op, payload)
    readonly Func<long> _now;
    readonly Action<string, bool> _log;
    readonly ConcurrentQueue<Item> _queue = new();
    readonly SemaphoreSlim _busy = new(1, 1);

    public AlertForwarder(Func<NotifySettings> settings, Action save, Func<string, string, Task> send, Action<string, bool> log, Func<long>? now = null)
    {
        _settings = settings; _save = save; _send = send; _log = log;
        _now = now ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    }

    public int Pending => _queue.Count;

    static object[] Recipients(NotifySettings s) =>
        s.Contacts.Where(c => (c.Voice || c.Sms) && NotifyStore.NormalizePhone(c.Phone) != null).Take(NotifyStore.MaxContacts)
            .Select(c => (object)new { name = c.Name, phone = NotifyStore.NormalizePhone(c.Phone), voice = c.Voice, sms = c.Sms }).ToArray();

    /// <summary>Nội dung gửi máy chủ cho một cảnh báo; null = cấu hình không yêu cầu gọi cho cảnh báo này.</summary>
    public string? Build(byte[] alert)
    {
        var s = _settings();
        if (!s.Enabled) return null;
        var to = Recipients(s);
        if (to.Length == 0) return null;
        try
        {
            using var d = JsonDocument.Parse(alert);
            var r = d.RootElement;
            string Str(string n) => r.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() ?? "" : "";
            var k = Str("k");
            if (k.Length == 0) return null;
            if (k.StartsWith("sec.", StringComparison.Ordinal) ? !s.Security : !s.Threshold) return null;
            var ts = r.TryGetProperty("ts", out var t) && t.TryGetInt64(out var ms) ? ms : _now();
            return JsonSerializer.Serialize(new { eventId = Guid.NewGuid().ToString("N"), k, lv = Str("lv"), txt = Str("txt"), ts, station = s.Station, recipients = to });
        }
        catch (JsonException) { return null; }
    }

    /// <summary>Gọi thử tới đúng danh sách đang lưu (tính vào hạn mức của máy chủ).</summary>
    public string TestPayload()
    {
        var s = _settings();
        return JsonSerializer.Serialize(new { eventId = Guid.NewGuid().ToString("N"), k = "test", lv = "high", txt = "gửi thử", ts = _now(), station = s.Station, recipients = Recipients(s) });
    }

    public string FallbackPayload()
    {
        var s = _settings();
        var on = s.Enabled && s.ServerFallback;
        return JsonSerializer.Serialize(new { recipients = on ? Recipients(s) : Array.Empty<object>(), station = s.Station, offlineDelaySec = Math.Clamp(s.OfflineDelayMin, 1, 60) * 60 });
    }

    /// <summary>Gắn vào ScadaHost.AlertRaised.</summary>
    public void OnAlert(byte[] alert)
    {
        var p = Build(alert);
        if (p == null) return;
        _queue.Enqueue(new Item(p, _now(), "cảnh báo"));
        while (_queue.Count > MaxQueue) _queue.TryDequeue(out _);
        _ = Task.Run(FlushAsync);
    }

    /// <summary>Gửi các việc đang chờ (gọi định kỳ). Lỗi mạng: giữ lại; máy chủ từ chối: bỏ và ghi nhật ký.</summary>
    public async Task FlushAsync()
    {
        if (!await _busy.WaitAsync(0)) return;
        try
        {
            var s = _settings();
            if (s.FallbackDirty && await SyncFallbackAsync() is { } err) _log("Chưa cập nhật được danh sách dự phòng trên máy chủ: " + err, true);
            while (_queue.TryPeek(out var item))
            {
                if (_now() - item.At > KeepMs) { _queue.TryDequeue(out _); _log("Bỏ một cảnh báo: quá 15 phút vẫn chưa gửi được lên máy chủ.", true); continue; }
                try { await _send("send", item.Payload); _log("Đã chuyển cảnh báo lên máy chủ để gọi / nhắn.", false); }
                catch (Exception e) when (e is HttpRequestException or TaskCanceledException or IOException) { return; }
                catch (InvalidOperationException e) { _log("Máy chủ không nhận cảnh báo: " + e.Message, true); }
                _queue.TryDequeue(out _);
            }
        }
        finally { _busy.Release(); }
    }

    /// <summary>Đưa (hoặc xoá) danh sách dự phòng trên máy chủ theo cấu hình. null = xong; còn lại là lỗi, sẽ thử lại.</summary>
    public async Task<string?> SyncFallbackAsync()
    {
        try
        {
            var payload = FallbackPayload();
            await _send("fallback", payload);
            if (payload == FallbackPayload()) { _settings().FallbackDirty = false; _save(); }
            return null;
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException or IOException or InvalidOperationException) { return e.Message; }
    }
}
