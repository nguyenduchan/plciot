using System.Text.Json;
using GatewayApp.Ui;

namespace GatewayApp;

/// <summary>
/// Trang "Gọi &amp; SMS": loại cảnh báo cần gọi, dự phòng khi gateway mất kết nối, gọi thử và kết quả gần đây. Người nhận chỉ XEM
/// ở đây: chủ gateway mời tài khoản trên webapp, mỗi người tự khai và xác nhận số của mình. Xem docs/ALERT-CALL-SMS.md.
/// </summary>
sealed class AlertPage : UserControl
{
    readonly MainForm _app;
    readonly DataGridView _list = new() { Dock = DockStyle.Top, Height = 150 };
    readonly DataGridView _events = new() { Dock = DockStyle.Fill };
    readonly Label _status = new() { AutoSize = false, Dock = DockStyle.Top, Height = 44, ForeColor = Theme.Muted, Font = Theme.Normal, Padding = new Padding(2, 4, 2, 0) };
    readonly CheckBox _on = Check("Bật cảnh báo bằng cuộc gọi / SMS");
    readonly CheckBox _threshold = Check("Khi giá trị vượt ngưỡng");
    readonly CheckBox _security = Check("Khi có cảnh báo bảo mật");
    readonly CheckBox _fallback = Check("Máy chủ tự báo khi gateway MẤT KẾT NỐI");
    readonly TextBox _station = new() { Width = 260, MaxLength = 40 };
    readonly NumericUpDown _delay = new() { Width = 70, Minimum = 1, Maximum = 60, Value = 5 };

    static CheckBox Check(string t) => new() { Text = t, AutoSize = true, ForeColor = Theme.Text, Font = Theme.Normal, Margin = new Padding(0, 6, 18, 0) };
    static Label Text_(string t) => new() { Text = t, AutoSize = true, ForeColor = Theme.Text, Font = Theme.Normal, Margin = new Padding(0, 8, 8, 0) };
    static FlowLayoutPanel Row(params Control[] c)
    {
        var p = new FlowLayoutPanel { Dock = DockStyle.Top, Height = 36, BackColor = Theme.Panel, WrapContents = false };
        p.Controls.AddRange(c);
        return p;
    }

    public AlertPage(MainForm app)
    {
        _app = app;
        BackColor = Theme.Bg; Padding = new Padding(18, 8, 18, 14);
        Skin.Grid(_list); Skin.Grid(_events); Skin.Input(_station); Skin.Input(_delay);
        _list.Columns.Add("name", "Tài khoản"); _list.Columns.Add("how", "Nhận bằng"); _list.Columns.Add("state", "Trạng thái");
        _list.Columns["name"]!.Width = 220; _list.Columns["how"]!.Width = 140; _list.Columns["state"]!.AutoSizeMode = DataGridViewAutoSizeColumnMode.Fill;
        _list.ReadOnly = true;
        foreach (var (n, t, w) in new[] { ("at", "Thời gian", 150), ("k", "Cảnh báo", 360), ("st", "Trạng thái", 140), ("r", "Kết quả", 240) })
        { _events.Columns.Add(n, t); _events.Columns[n]!.Width = w; }
        _events.Columns["r"]!.AutoSizeMode = DataGridViewAutoSizeColumnMode.Fill; _events.ReadOnly = true;

        var bar = new FlowLayoutPanel { Dock = DockStyle.Top, Height = 48, BackColor = Theme.Bg, Padding = new Padding(0, 4, 0, 6), WrapContents = false };
        var save = new FlatButton { Caption = "✔ Lưu", Width = 110, Primary = true };
        var test = new FlatButton { Caption = "Gửi thử", Width = 120 };
        var reload = new FlatButton { Caption = "↻ Tải lại", Width = 110 };
        save.Click += async (_, _) => await Guard(SaveAsync);
        test.Click += async (_, _) => await Guard(TestAsync);
        reload.Click += async (_, _) => await Guard(LoadEventsAsync);
        bar.Controls.AddRange(new Control[] { save, test, reload });

        var setCard = new Card { Title = "Cảnh báo và người nhận", Sub = "Mời người nhận trên webapp: Cài đặt → Cảnh báo bằng cuộc gọi / SMS · ở đây chỉ xem", Dock = DockStyle.Top, Height = 360, Padding = new Padding(8, 46, 8, 6) };
        // Dock=Top xếp ngược thứ tự thêm: thêm từ dưới lên
        foreach (var c in new Control[] { Row(_fallback), Row(Text_("Mất kết nối quá (phút) thì báo:"), _delay), Row(_threshold, _security), _list, Row(Text_("Tên trạm đọc trong cuộc gọi:"), _station), Row(_on) })
            setCard.Controls.Add(c);
        var evCard = new Card { Title = "Gần đây", Sub = "Lấy từ máy chủ", Dock = DockStyle.Fill, Padding = new Padding(6, 44, 6, 6) };
        evCard.Controls.Add(_events);
        Controls.Add(evCard); Controls.Add(setCard); Controls.Add(_status); Controls.Add(bar);
        VisibleChanged += async (_, _) => { if (Visible) { Fill(); await Guard(LoadEventsAsync); } };
    }

    void Say(string t, bool err = false) { _status.Text = t; _status.ForeColor = err ? Theme.Red : Theme.Text; }

    async Task Guard(Func<Task> f)
    {
        try { await f(); }
        catch (Exception e) { Say("Lỗi: " + Vn(e.Message), true); }
    }

    static string Vn(string code) => code switch
    {
        "alerting_disabled" => "máy chủ chưa bật gọi / SMS.",
        "gateway_not_enabled" => "gateway này chưa được máy chủ cho phép dùng gọi / SMS.",
        "gateway_unclaimed" => "gateway chưa có chủ (chưa ai quét QR).",
        "not_allowed" => "máy chủ không nhận chữ ký của gateway này (gateway bị khoá, chuyển máy, hoặc giờ máy sai).",
        "bad_recipients" => "máy chủ chưa được cập nhật theo bản gateway này.",
        _ => code,
    };

    void Fill()
    {
        var s = _app.Notify;
        _on.Checked = s.Enabled; _threshold.Checked = s.Threshold; _security.Checked = s.Security; _fallback.Checked = s.ServerFallback;
        _station.Text = s.Station; _delay.Value = Math.Clamp(s.OfflineDelayMin, 1, 60);
    }

    NotifySettings Read() => new()
    {
        Enabled = _on.Checked, Threshold = _threshold.Checked, Security = _security.Checked, ServerFallback = _fallback.Checked,
        Station = _station.Text.Trim(), OfflineDelayMin = (int)_delay.Value,
    };

    async Task SaveAsync()
    {
        var err = await _app.SaveNotifyAsync(Read());
        if (err != null) { Say(err, true); return; }
        Fill();
        Say("Đã lưu.");
    }

    async Task TestAsync()
    {
        if (!_app.Notify.Enabled) { Say("Bật cảnh báo và bấm Lưu trước khi gửi thử.", true); return; }
        if (!Ask.Yes(FindForm(), "Gọi / nhắn thử tới những người đã sẵn sàng? Cuộc gọi thử có thể bị tính phí.", "Gửi thử")) return;
        var r = await _app.AlertApiAsync("send", _app.Forwarder.TestPayload());
        var state = r.TryGetProperty("state", out var st) ? st.GetString() : "";
        Say(state == "open" ? "Máy chủ đã nhận, đang gọi / nhắn. Bấm ↻ Tải lại để xem kết quả." : "Máy chủ không thực hiện: " + (r.TryGetProperty("reason", out var why) ? why.GetString() : state), state != "open");
    }

    void FillPeople(JsonElement r)
    {
        _list.Rows.Clear();
        if (!r.TryGetProperty("people", out var people)) return;
        foreach (var p in people.EnumerateArray())
        {
            var state = p.GetProperty("state").GetString() switch
            {
                "pending" => "chờ người đó đồng ý",
                "declined" => "đã từ chối",
                _ => p.GetProperty("verified").GetBoolean() ? "sẵn sàng" : "chưa xác nhận số",
            };
            _list.Rows.Add(p.GetProperty("username").GetString(), p.GetProperty("voice").GetBoolean() ? "gọi + SMS" : "SMS", state);
        }
        _list.ClearSelection();
    }

    async Task LoadEventsAsync()
    {
        var r = await _app.AlertApiAsync("info", "{}");
        bool B(string n) => r.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.True;
        FillPeople(r);
        _events.Rows.Clear();
        foreach (var e in r.GetProperty("events").EnumerateArray())
        {
            var at = DateTimeOffset.FromUnixTimeMilliseconds(e.GetProperty("at").GetInt64()).ToLocalTime();
            var results = string.Join(", ", e.GetProperty("results").EnumerateArray().Select(x =>
                $"{(x.GetProperty("channel").GetString() == "voice" ? "gọi" : "SMS")} #{x.GetProperty("recipient").GetInt32() + 1}: {x.GetProperty("result").GetString() ?? x.GetProperty("state").GetString()}"));
            var reason = e.GetProperty("reason").GetString();
            _events.Rows.Add(at.ToString("dd/MM HH:mm:ss"), $"{e.GetProperty("key").GetString()} · {e.GetProperty("text").GetString()}",
                e.GetProperty("state").GetString() + (reason is null ? "" : $" ({reason})"), results);
        }
        Say(!B("enabled") ? "Máy chủ chưa bật gọi / SMS cho gateway này." : $"Máy chủ: gọi {(B("voice") ? "bật" : "tắt")}, SMS {(B("sms") ? "bật" : "tắt")} · dự phòng mất kết nối {(B("fallback") ? "đang lưu" : "không lưu")}.", !B("enabled"));
    }
}
