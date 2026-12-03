using System.Text.Json;
using Plciot.Scada.Services.Ui;

namespace GatewayApp;

/// <summary>Cảnh báo gọi tự động / SMS: người nhận lưu tại máy này, máy chủ chỉ thực hiện cuộc gọi. docs/ALERT-CALL-SMS.md.</summary>
public sealed partial class MainForm
{
    AlertPage _alertPage = null!;
    NotifySettings? _notify;
    AlertForwarder? _forwarder;
    readonly System.Windows.Forms.Timer _alertTimer = new() { Interval = 30_000 };

    internal NotifySettings Notify => _notify ??= NotifyStore.Load(NotifyStore.PathFor(SettingsPath));
    internal AlertForwarder Forwarder => _forwarder ??= new AlertForwarder(() => Notify, SaveNotify,
        async (op, payload) => await AlertApiAsync(op, payload), (t, warn) => _log.Add(warn ? "WARN" : "INFO", "gọi/SMS", t));

    void SaveNotify()
    {
        try { NotifyStore.Save(NotifyStore.PathFor(SettingsPath), Notify); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { _log.Add("WARN", "gọi/SMS", "Không lưu được danh sách người nhận: " + e.Message); }
    }

    internal async Task<JsonElement> AlertApiAsync(string op, string payload)
    {
        if (string.IsNullOrEmpty(_cfg.MqttId)) throw new InvalidOperationException("gateway chưa đăng ký cloud");
        using var http = new HttpClient { BaseAddress = new Uri(CloudPage.ServerOf(_cfg).Trim()), Timeout = TimeSpan.FromSeconds(20) };
        var (site, device) = CloudSiteDevice();
        return await new GatewayEnrollClient(http).AlertAsync(op, site, device, Identity(), payload);
    }

    void StartAlerts()
    {
        _alertTimer.Tick += async (_, _) => await Forwarder.FlushAsync();
        _alertTimer.Start();
        FormClosed += (_, _) => _alertTimer.Dispose();
    }

    /// <summary>Lưu danh sách người nhận (cần mở khoá như sửa cấu hình) rồi cập nhật bản dự phòng trên máy chủ. null = xong.</summary>
    internal async Task<string?> SaveNotifyAsync(NotifySettings next)
    {
        if (!await EnsureUnlockedAsync("Nhập mật khẩu gateway để đổi người nhận cảnh báo")) return "Chưa mở khoá gateway — không thay đổi gì.";
        var hadFallback = Notify.ServerFallback || Notify.FallbackDirty;
        next.FallbackDirty = hadFallback || next.ServerFallback;
        _notify = next;
        SaveNotify();
        if (!next.FallbackDirty) return null;
        var err = await Forwarder.SyncFallbackAsync();
        return err == null ? null : "Đã lưu tại máy. Chưa cập nhật được máy chủ (sẽ tự thử lại): " + err;
    }
}
