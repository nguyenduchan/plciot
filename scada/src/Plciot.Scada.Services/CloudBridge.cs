using System.Collections.Concurrent;
using System.Diagnostics;
using System.Security.Authentication;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using MQTTnet;
using MQTTnet.Client;
using MQTTnet.Protocol;

namespace Plciot.Scada;

public enum CloudState { Disabled, Disconnected, Connecting, Connected }

/// <summary>
/// Đóng gói MQTT cục bộ (không mã hoá) thành MQTT qua TLS gửi lên máy chủ cloud:
/// telemetry/status/ack/history đi lên; chỉ topic cmd đi xuống (và phải qua kiểm tra ở <see cref="ScadaEngine"/>).
/// Không bao giờ publish cmd lên cloud nên không thể tạo vòng lặp.
/// </summary>
public sealed class CloudBridge : IAsyncDisposable
{
    const int MaxPayload = 4096;     // khớp max_packet_size của broker cloud (telemetry/status/ack/history); telemetry lớn hơn → tách (TelemetrySplit)
    const int MaxConfigPayload = 16384;   // bản tin config (khai báo thiết bị) lớn hơn; broker cloud cho phép 16 KB

    readonly ScadaConfig _cfg;
    readonly IMqttClient _client;
    readonly ConcurrentDictionary<string, (byte[] Payload, bool Retain)> _latest = new();
    readonly ConcurrentDictionary<string, long> _lastTele = new();
    readonly ConcurrentDictionary<string, (byte[] Payload, bool Retain)> _pendingTele = new();
    readonly ConcurrentDictionary<string, byte[]> _lastSent = new();
    long _expediteUntil;                                   // Stopwatch ticks: tới lúc này telemetry gửi ngay, không chờ khoảng chống dồn
    readonly string _cmdTopic;
    /// <summary>Cài đặt từ xa (GatewayAdmin qua server): server ghi gw/&lt;mqttId&gt;/rpc, gateway trả các phần lên …/rpcr.</summary>
    readonly string _rpcTopic;
    TaskCompletionSource _dropped = new(TaskCreationOptions.RunContinuationsAsynchronously);
    volatile CloudState _state;

    public CloudState State
    {
        get => _state;
        private set { if (_state == value) return; _state = value; StateChanged?.Invoke(value); }
    }
    public event Action<CloudState>? StateChanged;
    public event Action<string>? Log;
    /// <summary>Lệnh nhận từ cloud (payload thô, CHƯA kiểm tra).</summary>
    public event Func<byte[], Task>? CommandReceived;
    /// <summary>Yêu cầu cài đặt từ xa nhận từ cloud (payload thô, CHƯA kiểm chữ ký — ScadaHost kiểm).</summary>
    public event Func<byte[], Task>? RpcReceived;

    public CloudBridge(ScadaConfig cfg)
    {
        _cfg = cfg;
        _cmdTopic = cfg.BaseTopic + "/cmd";
        _rpcTopic = cfg.BaseTopic + "/rpc";
        _client = new MqttFactory().CreateMqttClient();
        _client.ApplicationMessageReceivedAsync += OnMessage;
        _client.DisconnectedAsync += e => { _dropped.TrySetResult(); return Task.CompletedTask; };
        _state = cfg.CloudEnabled ? CloudState.Disconnected : CloudState.Disabled;
    }

    public async Task RunAsync(CancellationToken ct)
    {
        if (!_cfg.CloudEnabled) return;
        var delay = TimeSpan.FromSeconds(2);
        var flusher = FlushLoopAsync(ct);
        while (!ct.IsCancellationRequested)
        {
            try
            {
                State = CloudState.Connecting;
                _dropped = new(TaskCreationOptions.RunContinuationsAsynchronously);
                var res = await _client.ConnectAsync(BuildOptions(), ct);
                if (res.ResultCode != MqttClientConnectResultCode.Success)
                    throw new InvalidOperationException($"cloud từ chối: {res.ResultCode}");
                await _client.SubscribeAsync(new MqttClientSubscribeOptionsBuilder()
                    .WithTopicFilter(_cmdTopic, MqttQualityOfServiceLevel.AtMostOnce)
                    .WithTopicFilter(_rpcTopic, MqttQualityOfServiceLevel.AtLeastOnce).Build(), ct);
                State = CloudState.Connected;
                Log?.Invoke($"Đã nối cloud {_cfg.CloudHost}:{_cfg.CloudPort} ({_cfg.CloudTransport}, TLS)");
                delay = TimeSpan.FromSeconds(2);
                foreach (var (topic, v) in _latest.ToArray())          // đồng bộ lại trạng thái hiện tại lên cloud
                    await SendAsync(topic, v.Payload, v.Retain, ct);
                await Task.WhenAny(_dropped.Task, Task.Delay(Timeout.Infinite, ct));
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { break; }
            catch (Exception ex)
            {
                Log?.Invoke($"Cloud: {ex.Message}");
            }
            State = CloudState.Disconnected;
            try { await Task.Delay(delay, ct); } catch (OperationCanceledException) { break; }
            delay = TimeSpan.FromSeconds(Math.Min(delay.TotalSeconds * 2, 30));
        }
        // tắt chủ động thì LWT không chạy: tự báo offline để webapp không thấy trạng thái cũ
        try { await SendAsync(_cfg.BaseTopic + "/status", Encoding.ASCII.GetBytes("offline"), true, CancellationToken.None); } catch { /* ignore */ }
        try { if (_client.IsConnected) await _client.DisconnectAsync(); } catch { /* ignore */ }
        State = _cfg.CloudEnabled ? CloudState.Disconnected : CloudState.Disabled;
        await flusher.ContinueWith(_ => { });
    }

    MqttClientOptions BuildOptions()
    {
        var tls = new MqttClientTlsOptionsBuilder()
            .UseTls()
            .WithTargetHost(_cfg.CloudHost)
            .WithSslProtocols(SslProtocols.Tls12 | SslProtocols.Tls13)
            .WithCertificateValidationHandler(ValidateServerCert)
            .Build();
        var b = new MqttClientOptionsBuilder()
            .WithClientId($"scada-{_cfg.Site}-{_cfg.Device}-{_cfg.ClientSuffix}")
            .WithCredentials(_cfg.CloudUser, _cfg.CloudPassword)
            .WithCleanSession()
            .WithKeepAlivePeriod(TimeSpan.FromSeconds(30))
            .WithTimeout(TimeSpan.FromSeconds(10))
            .WithWillTopic(_cfg.BaseTopic + "/status")
            .WithWillPayload(Encoding.ASCII.GetBytes("offline"))
            .WithWillRetain()
            .WithWillQualityOfServiceLevel(MqttQualityOfServiceLevel.AtLeastOnce)
            .WithTlsOptions(tls);
        if (_cfg.CloudTransport == "wss")
            b.WithWebSocketServer(o => o.WithUri($"wss://{_cfg.CloudHost}:{_cfg.CloudPort}{_cfg.CloudWsPath}"));
        else
            b.WithTcpServer(_cfg.CloudHost, _cfg.CloudPort);
        return b.Build();
    }

    bool ValidateServerCert(MqttClientCertificateValidationEventArgs ctx)
    {
        if (CloudPins.Parse(_cfg.CloudPinSha256).Length > 0)
        {
            // ghim chứng chỉ: chấp nhận đúng các chứng chỉ trong danh sách (đang dùng + dự phòng, kể cả tự ký), từ chối mọi chứng chỉ khác
            using var cert = new X509Certificate2(ctx.Certificate);
            return CloudPins.Matches(_cfg.CloudPinSha256, Convert.ToHexString(cert.GetCertHash(System.Security.Cryptography.HashAlgorithmName.SHA256)));
        }
        return ctx.SslPolicyErrors == System.Net.Security.SslPolicyErrors.None;
    }

    async Task OnMessage(MqttApplicationMessageReceivedEventArgs e)
    {
        var topic = e.ApplicationMessage.Topic;
        if (topic == _rpcTopic)
        {
            // chạy riêng: một yêu cầu chậm (lưu cấu hình, khởi động lại đọc PLC) không chặn luồng nhận lệnh điều khiển
            var payload = e.ApplicationMessage.PayloadSegment.ToArray();
            if (payload.Length <= MaxConfigPayload && RpcReceived is { } rh) _ = Task.Run(() => rh(payload));
            return;
        }
        if (topic != _cmdTopic) return;
        var h = CommandReceived;
        if (h != null) await h(e.ApplicationMessage.PayloadSegment.ToArray());
    }

    /// <summary>Gửi lên cloud (hoặc ghi nhớ để đồng bộ khi nối lại). Telemetry bị gộp theo CloudTelemetryMinMs.</summary>
    public void Forward(string topic, byte[] payload, bool retain)
    {
        // Chưa có user: chỉ setting (config) + status; không đưa data lên cloud
        if (!_cfg.CloudSendData && (topic.EndsWith("/telemetry", StringComparison.Ordinal) || topic.EndsWith("/history", StringComparison.Ordinal))) return;
        var isConfig = topic.EndsWith("/config", StringComparison.Ordinal);
        if (!_cfg.CloudEnabled) return;
        var isTele = topic.EndsWith("/telemetry", StringComparison.Ordinal);
        // Telemetry lớn KHÔNG bị bỏ: SendAsync tách theo thiết bị con (TelemetrySplit) — vẫn qua cổng chống dồn như MỘT gói
        if (!isTele && payload.Length > (isConfig ? MaxConfigPayload : MaxPayload))
        {
            if (isConfig) Log?.Invoke($"Bản tin setting {payload.Length} byte vượt giới hạn {MaxConfigPayload} — KHÔNG đồng bộ được lên server, hãy bớt thiết bị/field");
            return;
        }
        if (retain) _latest[topic] = (payload, retain);
        if (State != CloudState.Connected) return;
        if (topic.EndsWith("/telemetry", StringComparison.Ordinal))
        {
            var now = Stopwatch.GetTimestamp();
            var last = _lastTele.GetOrAdd(topic, 0);
            if (last != 0 && Stopwatch.GetElapsedTime(last, now).TotalMilliseconds < RequiredGapMs(topic, payload))
            {
                _pendingTele[topic] = (payload, retain);
                return;
            }
            _lastTele[topic] = now;
            _lastSent[topic] = payload;
            _pendingTele.TryRemove(topic, out _);
        }
        _ = SendAsync(topic, payload, retain, CancellationToken.None);
    }

    long _liveUntil;   // Stopwatch ticks: tới lúc này có người đang xem webapp → gửi nhanh
    /// <summary>Server báo có người đang xem webapp: gửi nhanh trong <paramref name="ttlSec"/> giây (mỗi lần báo gia hạn). Hết hạn → về tốc độ lưu.</summary>
    public void SetLive(int ttlSec)
    {
        ttlSec = Math.Clamp(ttlSec, 5, 600);
        var was = IsLive;
        Interlocked.Exchange(ref _liveUntil, Stopwatch.GetTimestamp() + (long)ttlSec * Stopwatch.Frequency);
        if (!was) Log?.Invoke("Có người xem webapp — gửi dữ liệu nhanh");
    }
    public bool IsLive => Stopwatch.GetTimestamp() < Interlocked.Read(ref _liveUntil);

    /// <summary>Khoảng cách tối thiểu giữa hai lần gửi: xem <see cref="TelemetryGate"/> (có người xem → tần suất gửi; không ai xem → tần suất lưu; vừa có lệnh → ngay). Không xét dữ liệu đổi hay không.</summary>
    double RequiredGapMs(string topic, byte[] payload)
    {
        return TelemetryGate.GapMs(Stopwatch.GetTimestamp() < Interlocked.Read(ref _expediteUntil), IsLive,
            _cfg.CloudIdleTelemetryMs, _cfg.CloudTelemetryMinMs);
    }

    /// <summary>Sau lệnh điều khiển: trong <paramref name="ms"/> tới, telemetry (trạng thái mới của PLC) được gửi lên ngay.</summary>
    public void Expedite(int ms = 3000) =>
        Interlocked.Exchange(ref _expediteUntil, Stopwatch.GetTimestamp() + (long)(ms / 1000.0 * Stopwatch.Frequency));

    /// <summary>Gửi trực tiếp một phản hồi (ví dụ từ chối lệnh) lên cloud.</summary>
    public Task PublishAckAsync(string json) =>
        State == CloudState.Connected
            ? SendAsync(_cfg.BaseTopic + "/ack", Encoding.UTF8.GetBytes(json), false, CancellationToken.None)
            : Task.CompletedTask;

    /// <summary>Một phần trả lời cài đặt từ xa (≤ 4 KB) lên …/rpcr, QoS 1. false = chưa nối cloud.</summary>
    public async Task<bool> PublishRpcReplyAsync(byte[] part)
    {
        if (State != CloudState.Connected || !_client.IsConnected || part.Length > MaxPayload) return false;
        try
        {
            var r = await _client.PublishAsync(new MqttApplicationMessageBuilder().WithTopic(_cfg.BaseTopic + "/rpcr").WithPayload(part)
                .WithRetainFlag(false).WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtLeastOnce).Build());
            return r.IsSuccess;
        }
        catch (Exception ex) { Log?.Invoke($"Gửi trả lời cài đặt từ xa lỗi: {ex.Message}"); return false; }
    }

    /// <summary>Gửi một gói bù dữ liệu (telemetry có ts gốc, bf=1) với QoS 1, không retain. false = chưa gửi được (mất kết nối) → giữ lại gửi sau.</summary>
    public async Task<bool> SendBackfillAsync(byte[] payload, CancellationToken ct)
    {
        if (State != CloudState.Connected || !_client.IsConnected) return false;
        try
        {
            // gói lớn: tách theo thiết bị con, cùng ts (server nhận từng phần, bỏ trùng theo nội dung)
            foreach (var part in TelemetrySplit.Split(payload, MaxPayload, Log))
            {
                var r = await _client.PublishAsync(new MqttApplicationMessageBuilder().WithTopic(_cfg.BaseTopic + "/telemetry").WithPayload(part)
                    .WithRetainFlag(false).WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtLeastOnce).Build(), ct);
                if (!r.IsSuccess) return false;
            }
            return true;
        }
        catch (Exception ex) { Log?.Invoke($"Gửi bù dữ liệu lỗi: {ex.Message}"); return false; }
    }

    async Task SendAsync(string topic, byte[] payload, bool retain, CancellationToken ct)
    {
        try
        {
            if (!_client.IsConnected) return;
            // telemetry > MaxPayload: gửi thành nhiều phần (part/parts) ngay liền nhau; phần retain cuối giữ trên broker,
            // các phần còn lại tới trong ≤ 1 giây khi có người mở webapp (server báo sys:live)
            var parts = topic.EndsWith("/telemetry", StringComparison.Ordinal) && payload.Length > MaxPayload
                ? TelemetrySplit.Split(payload, MaxPayload, Log) : new List<byte[]> { payload };
            foreach (var part in parts)
                await _client.PublishAsync(new MqttApplicationMessageBuilder().WithTopic(topic).WithPayload(part)
                    .WithRetainFlag(retain).WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtMostOnce).Build(), ct);
        }
        catch (Exception ex) { Log?.Invoke($"Gửi {topic} lỗi: {ex.Message}"); }
    }

    async Task FlushLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try { await Task.Delay(25, ct); } catch (OperationCanceledException) { return; }
            foreach (var topic in _pendingTele.Keys.ToArray())
            {
                var last = _lastTele.GetOrAdd(topic, 0);
                if (!_pendingTele.TryGetValue(topic, out var pend)) continue;
                if (last != 0 && Stopwatch.GetElapsedTime(last).TotalMilliseconds < RequiredGapMs(topic, pend.Payload)) continue;
                if (_pendingTele.TryRemove(topic, out var v) && State == CloudState.Connected)
                {
                    _lastTele[topic] = Stopwatch.GetTimestamp();
                    _lastSent[topic] = v.Payload;
                    await SendAsync(topic, v.Payload, v.Retain, ct);
                }
            }
        }
    }

    public async ValueTask DisposeAsync()
    {
        try { if (_client.IsConnected) await _client.DisconnectAsync(); } catch { /* ignore */ }
        _client.Dispose();
    }
}
