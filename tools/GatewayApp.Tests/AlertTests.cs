using System.Text;
using System.Text.Json;
using GatewayApp;
using Plciot.Scada;

public class AlertTests : IDisposable
{
    readonly string _dir = Path.Combine(Path.GetTempPath(), "gwal-" + Guid.NewGuid().ToString("N"));
    string Settings => Path.Combine(_dir, "gateway-app", "config.json");

    public AlertTests() { Directory.CreateDirectory(Path.GetDirectoryName(Settings)!); }
    public void Dispose() { try { Directory.Delete(_dir, true); } catch { } }

    static NotifySettings Sample() => new() { Enabled = true, Station = "Trạm bơm", Contacts = { new NotifyContact { Name = "An", Phone = "0912345678" } } };
    static byte[] Alert(string k) => Encoding.UTF8.GetBytes($"{{\"k\":\"{k}\",\"lv\":\"high\",\"txt\":\"x\",\"ts\":1000}}");

    [Theory]
    [InlineData("+84 912.345.678", "0912345678")]
    [InlineData("84912345678", "0912345678")]
    [InlineData("19001234", null)]
    [InlineData("+1 202 555 0100", null)]
    public void PhoneRules(string raw, string? expected) => Assert.Equal(expected, NotifyStore.NormalizePhone(raw));

    [Fact]
    public void StoreIsEncryptedAndSurvivesBackupRestore()
    {
        ConfigStore.Save(Settings, new ScadaConfig { Site = "a", ConfigSchema = 1 });
        var path = NotifyStore.PathFor(Settings);
        NotifyStore.Save(path, Sample());
        Assert.DoesNotContain("0912345678", Encoding.UTF8.GetString(File.ReadAllBytes(path)));
        var svc = new BackupService(Settings, _dir, "v", 1, "M");
        var key = svc.CreateKey();
        var info = svc.Create("manual");
        File.Delete(path);
        var r = svc.Restore(info.Path, key, apply: true);
        Assert.True(r.Ok, r.Error);
        Assert.Equal("0912345678", NotifyStore.Load(path).Contacts.Single().Phone);
    }

    [Fact]
    public void BuildHonoursSwitches()
    {
        var s = Sample();
        var f = new AlertForwarder(() => s, () => { }, (_, _) => Task.CompletedTask, (_, _) => { });
        using var d = JsonDocument.Parse(f.Build(Alert("tank.level"))!);
        Assert.Equal("0912345678", d.RootElement.GetProperty("recipients")[0].GetProperty("phone").GetString());
        Assert.Null(f.Build(Alert("sec.logic_changed")));       // cảnh báo bảo mật mặc định không gọi
        s.Enabled = false;
        Assert.Null(f.Build(Alert("tank.level")));
        using var fb = JsonDocument.Parse(f.FallbackPayload()); // tắt → xoá bản dự phòng trên máy chủ
        Assert.Equal(0, fb.RootElement.GetProperty("recipients").GetArrayLength());
    }

    [Fact]
    public async Task RetriesSameEventAfterNetworkErrorThenExpires()
    {
        var s = Sample();
        long now = 0;
        var online = false;
        var sent = new List<string>();
        var f = new AlertForwarder(() => s, () => { }, (_, p) => { if (!online) throw new HttpRequestException("down"); sent.Add(p); return Task.CompletedTask; }, (_, _) => { }, () => now);
        f.OnAlert(Alert("a.b"));
        await Task.Delay(100);
        await f.FlushAsync();
        Assert.Equal(1, f.Pending);
        online = true;
        await f.FlushAsync();
        Assert.Single(sent);
        online = false;
        f.OnAlert(Alert("a.c"));
        await Task.Delay(100);
        now = AlertForwarder.KeepMs + 1;
        await f.FlushAsync();
        Assert.Equal(0, f.Pending);
    }
}
