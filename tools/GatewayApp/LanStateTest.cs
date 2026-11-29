using System.Text.Json;

namespace GatewayApp;

/// <summary>
/// --lanstate KQ.txt --lan-target IP:443 [--state-watch N]: đọc GET /api/state NGUYÊN JSON của board Waveshare THẬT (khoá PC đã ghép),
/// in mục Diag (RAM trong trống / thấp nhất / khối liền, stack còn lại, lượt dài nhất của từng task) — theo dõi treo / rò bộ nhớ sau cập nhật.
/// N &gt; 1: đọc N lần cách 30 s.
/// </summary>
public sealed partial class MainForm
{
    public async Task LanStateAsync(string result)
    {
        var args = RunOptions.Args;
        var target = ArgValue(args, "--lan-target"); var i = target.LastIndexOf(':');
        var host = i > 0 ? target[..i] : target; var port = i > 0 ? int.Parse(target[(i + 1)..]) : 443;
        var lines = new List<string>();
        try
        {
            var c = (await RemoteClient.ConnectMcuAsync(host, port, Identity(), _ => true)).Client;
            int.TryParse(ArgValue(args, "--state-watch"), out var n); if (n < 1) n = 1;
            for (var k = 0; k < n; k++)
            {
                if (k > 0) await Task.Delay(30000);
                var st = await c.StateRawAsync();
                var d = st.TryGetProperty("Diag", out var x) ? x : default;
                lines.Add($"{DateTime.Now:HH:mm:ss} Status={Str(st, "Status")} Cloud={Str(st, "Cloud")} Boot={Str(st, "BootReason")} SafeMode={Str(st, "SafeMode")} "
                          + (d.ValueKind == JsonValueKind.Object ? $"Up={Str(d, "UptimeSec")}s HeapFree={Str(d, "HeapFree")} HeapMin={Str(d, "HeapMin")} HeapBlock={Str(d, "HeapBlock")} Psram={Str(d, "PsramFree")}" : "(không có Diag — firmware cũ)"));
                if (d.ValueKind == JsonValueKind.Object && d.TryGetProperty("Tasks", out var ts))
                    foreach (var t in ts.EnumerateObject())
                        lines.Add($"    {t.Name,-6} MaxGapMs={Str(t.Value, "MaxGapMs"),-6} LimitMs={Str(t.Value, "LimitMs"),-6} StackFree={Str(t.Value, "StackFree")}");
                File.WriteAllLines(result, lines);
            }
        }
        catch (Exception e) { lines.Add("FAIL " + RemoteClient.Explain(e) + " | " + e.GetType().Name); }
        File.WriteAllLines(result, lines);
        Close();
    }

    static string Str(JsonElement e, string k) => e.ValueKind == JsonValueKind.Object && e.TryGetProperty(k, out var v) ? v.ToString() : "-";
}
