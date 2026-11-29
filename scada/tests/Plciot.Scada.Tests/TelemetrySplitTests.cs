using System.Text;
using System.Text.Json.Nodes;
using Plciot.Scada;
using Xunit;

namespace Plciot.Scada.Tests;

/// <summary>Tách gói telemetry lớn theo thiết bị con (cùng quy tắc với firmware board).</summary>
public class TelemetrySplitTests
{
    static byte[] Make(int devices, int fields, string extraHead = "")
    {
        var d = new JsonObject();
        for (var i = 0; i < devices; i++)
        {
            var f = new JsonObject();
            for (var j = 0; j < fields; j++) f[$"field_{j:00}"] = 1234.567 + j;
            d[$"dev{i:000}"] = f;
        }
        var o = JsonNode.Parse("{\"schema\":2" + extraHead + "}")!.AsObject();
        o["d"] = d;
        return Encoding.UTF8.GetBytes(o.ToJsonString());
    }

    [Fact]
    public void SmallPayload_IsUnchanged()
    {
        var p = Make(3, 4);
        var parts = TelemetrySplit.Split(p);
        Assert.Single(parts);
        Assert.Same(p, parts[0]);
    }

    [Fact]
    public void LargePayload_SplitsByDevice_KeepsAllDevicesAndHead()
    {
        var p = Make(60, 8, ",\"bf\":1,\"ts\":1700000000000");
        Assert.True(p.Length > 4096);
        var parts = TelemetrySplit.Split(p);
        Assert.True(parts.Count > 1);
        var seen = new HashSet<string>();
        for (var i = 0; i < parts.Count; i++)
        {
            Assert.True(parts[i].Length <= 4096, $"phần {i + 1} dài {parts[i].Length}");
            var o = JsonNode.Parse(parts[i])!.AsObject();
            Assert.Equal(2, (int)o["schema"]!);
            Assert.Equal(1, (int)o["bf"]!);
            Assert.Equal(1700000000000L, (long)o["ts"]!);
            Assert.Equal(i + 1, (int)o["part"]!);
            Assert.Equal(parts.Count, (int)o["parts"]!);
            foreach (var kv in o["d"]!.AsObject())
            {
                Assert.True(seen.Add(kv.Key), $"thiết bị {kv.Key} lặp");
                Assert.Equal(8, kv.Value!.AsObject().Count);   // không cắt giữa một thiết bị
            }
        }
        Assert.Equal(60, seen.Count);
    }

    [Fact]
    public void OversizedSingleDevice_IsDropped_WithLog()
    {
        var p = Make(1, 400);
        var logs = new List<string>();
        var parts = TelemetrySplit.Split(p, 4096, logs.Add);
        Assert.Empty(parts);
        Assert.Contains(logs, l => l.Contains("dev000"));
    }
}
