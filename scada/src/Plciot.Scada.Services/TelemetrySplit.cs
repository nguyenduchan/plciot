using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Plciot.Scada;

/// <summary>
/// Tách gói telemetry lớn (hàm thuần, test được) — CÙNG quy tắc với firmware board (gateway-mcu engineTelemetryParts):
/// bình thường MỘT gói chung cho cả gateway (<c>{"schema":2,"d":{thiết bị:{field:số}}}</c>); chỉ khi vượt giới hạn bản tin
/// (4096 byte — max của broker + server) mới chia theo THIẾT BỊ CON thành nhiều gói, mỗi gói giữ nguyên phần đầu (schema, ts, bf)
/// và thêm <c>"part"</c>/<c>"parts"</c>. Không cắt giữa một thiết bị: server và webapp gộp theo khoá thiết bị nên nhận như một gói.
/// Thiết bị một mình đã vượt giới hạn (quá nhiều field) bị bỏ + báo log.
/// </summary>
public static class TelemetrySplit
{
    /// <summary>Kích thước mục tiêu mỗi phần (chừa chỗ cho phần đầu và khoá part/parts).</summary>
    public const int PartBudget = 3800;

    public static List<byte[]> Split(byte[] payload, int maxBytes = 4096, Action<string>? log = null)
    {
        if (payload.Length <= maxBytes) return new() { payload };
        JsonObject? root;
        try { root = JsonNode.Parse(payload) as JsonObject; } catch (JsonException) { return new(); }
        if (root?["d"] is not JsonObject d || d.Count == 0) { log?.Invoke($"Gói telemetry {payload.Length} byte vượt {maxBytes} và không tách được (không có d)"); return new(); }

        var head = new JsonObject();
        foreach (var kv in root) if (kv.Key is not ("d" or "r" or "part" or "parts")) head[kv.Key] = kv.Value?.DeepClone();
        var budget = Math.Min(maxBytes, PartBudget) - Encoding.UTF8.GetByteCount(head.ToJsonString()) - 32;

        var groups = new List<List<(string Key, JsonNode? Value)>>();
        var cur = new List<(string, JsonNode?)>();
        var size = 0;
        foreach (var kv in d)
        {
            var len = Encoding.UTF8.GetByteCount(JsonSerializer.Serialize(kv.Key)) + Encoding.UTF8.GetByteCount(kv.Value?.ToJsonString() ?? "null") + 2;
            if (len > budget) { log?.Invoke($"Thiết bị {kv.Key} có quá nhiều field ({len} byte) — không gửi được lên cloud"); continue; }
            if (size + len > budget && cur.Count > 0) { groups.Add(cur); cur = new(); size = 0; }
            cur.Add((kv.Key, kv.Value)); size += len;
        }
        if (cur.Count > 0) groups.Add(cur);

        var parts = new List<byte[]>(groups.Count);
        for (var i = 0; i < groups.Count; i++)
        {
            var o = (JsonObject)head.DeepClone();
            var dd = new JsonObject();
            foreach (var (k, v) in groups[i]) dd[k] = v?.DeepClone();
            o["d"] = dd;
            if (groups.Count > 1) { o["part"] = i + 1; o["parts"] = groups.Count; }
            parts.Add(Encoding.UTF8.GetBytes(o.ToJsonString()));
        }
        return parts;
    }
}
