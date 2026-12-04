using System.Security.Cryptography;
using System.Text.Json;

namespace GatewayApp;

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
}

/// <summary>
/// Cài đặt cảnh báo gọi / SMS của gateway: file "&lt;cấu hình&gt;.notify.dat", mã hoá DPAPI của máy. KHÔNG chứa số điện thoại — người
/// nhận là tài khoản trên webapp (mỗi người tự khai số của mình). Trong gói sao lưu nằm ở dạng thường rồi được gói mã hoá bằng khoá
/// khôi phục (BackupService), khôi phục thì mã hoá lại bằng DPAPI máy mới. docs/ALERT-CALL-SMS.md.
/// </summary>
static class NotifyStore
{
    static readonly JsonSerializerOptions Json = new() { WriteIndented = true };

    public static string PathFor(string settingsPath) => Path.ChangeExtension(settingsPath, ".notify.dat");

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
