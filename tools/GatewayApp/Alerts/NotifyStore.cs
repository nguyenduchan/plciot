using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace GatewayApp;

/// <summary>Một người nhận cảnh báo (gọi tự động và/hoặc SMS).</summary>
sealed class NotifyContact
{
    public string Name { get; set; } = "";
    public string Phone { get; set; } = "";
    public bool Voice { get; set; } = true;
    public bool Sms { get; set; }
}

sealed class NotifySettings
{
    public bool Enabled { get; set; }
    public string Station { get; set; } = "";
    public bool Threshold { get; set; } = true;
    public bool Security { get; set; }
    /// <summary>Lưu (mã hoá) danh sách người nhận trên máy chủ để máy chủ báo khi gateway MẤT KẾT NỐI.</summary>
    public bool ServerFallback { get; set; }
    public int OfflineDelayMin { get; set; } = 5;
    /// <summary>Máy chủ chưa nhận thay đổi "dự phòng" gần nhất — thử lại sau.</summary>
    public bool FallbackDirty { get; set; }
    public List<NotifyContact> Contacts { get; set; } = new();
}

/// <summary>
/// Số điện thoại người nhận LƯU TRÊN GATEWAY: file "&lt;cấu hình&gt;.notify.dat", mã hoá DPAPI của máy. Trong gói sao lưu nằm ở dạng
/// thường rồi được gói mã hoá bằng khoá khôi phục (BackupService), khôi phục thì mã hoá lại bằng DPAPI máy mới. docs/ALERT-CALL-SMS.md.
/// </summary>
static partial class NotifyStore
{
    public const int MaxContacts = 3;
    static readonly JsonSerializerOptions Json = new() { WriteIndented = true };

    public static string PathFor(string settingsPath) => Path.ChangeExtension(settingsPath, ".notify.dat");

    [GeneratedRegex(@"^0[35789]\d{8}$")]
    private static partial Regex Mobile();

    /// <summary>Chỉ số di động Việt Nam (cùng quy tắc với server). → "09…" | null.</summary>
    public static string? NormalizePhone(string? raw)
    {
        var p = new string((raw ?? "").Where(c => !char.IsWhiteSpace(c) && c is not ('.' or '-' or '(' or ')')).ToArray());
        if (p.StartsWith("+84", StringComparison.Ordinal)) p = "0" + p[3..];
        else if (p.Length == 11 && p.StartsWith("84", StringComparison.Ordinal)) p = "0" + p[2..];
        return Mobile().IsMatch(p) ? p : null;
    }

    public static NotifySettings Load(string path)
    {
        try
        {
            var plain = ReadPlain(path);
            return plain == null ? new() : JsonSerializer.Deserialize<NotifySettings>(plain) ?? new();
        }
        catch (Exception e) when (e is IOException or CryptographicException or JsonException) { return new(); }
    }

    public static void Save(string path, NotifySettings s) => WritePlain(path, JsonSerializer.SerializeToUtf8Bytes(s, Json));

    public static byte[]? ReadPlain(string path)
    {
        if (!File.Exists(path)) return null;
        var raw = File.ReadAllBytes(path);
        return OperatingSystem.IsWindows() ? ProtectedData.Unprotect(raw, null, DataProtectionScope.LocalMachine) : raw;
    }

    public static void WritePlain(string path, byte[] plain)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(path))!);
        var enc = OperatingSystem.IsWindows() ? ProtectedData.Protect(plain, null, DataProtectionScope.LocalMachine) : plain;
        var tmp = path + ".tmp";
        File.WriteAllBytes(tmp, enc);
        File.Move(tmp, path, overwrite: true);
    }
}
