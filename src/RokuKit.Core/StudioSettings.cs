using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace RokuKit.Core;

/// <summary>What the Studio remembers between two starts.</summary>
public sealed class StudioSettings
{
    public string? LastChannelDir { get; set; }
    public bool AutoReload { get; set; }
    public bool ShowInspector { get; set; }
    public string? LastDeviceHost { get; set; }
    /// <summary>Developer passwords by host. Base64 of Windows DPAPI data that only this Windows user can open.</summary>
    public Dictionary<string, string> ProtectedDevPasswords { get; set; } = new(StringComparer.OrdinalIgnoreCase);
}

/// <summary>
/// Keeps <see cref="StudioSettings"/> in a file of the current user. A developer password is stored only when asked to, and only
/// encrypted with DPAPI in the CurrentUser scope. Signing passwords are never stored.
/// </summary>
public sealed class StudioSettingsStore
{
    private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("RokuKit.Studio.DevPassword.v1");
    private static readonly JsonSerializerOptions Json = new() { WriteIndented = true };

    public string FilePath { get; }
    public StudioSettings Settings { get; }

    public StudioSettingsStore(string? filePath = null)
    {
        FilePath = filePath ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "RokuKit", "studio.json");
        Settings = Load(FilePath);
    }

    private static StudioSettings Load(string path)
    {
        try
        {
            if (File.Exists(path) && JsonSerializer.Deserialize<StudioSettings>(File.ReadAllText(path)) is { } s)
            {
                s.ProtectedDevPasswords = new Dictionary<string, string>(s.ProtectedDevPasswords ?? [], StringComparer.OrdinalIgnoreCase);
                return s;
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
        {
            // A damaged file costs the remembered values, not the start of the Studio.
        }
        return new StudioSettings();
    }

    /// <summary>Writes the file. Returns why it did not work, or null.</summary>
    public string? Save()
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(FilePath)!);
            var temp = $"{FilePath}.{Guid.NewGuid():N}.tmp";
            File.WriteAllText(temp, JsonSerializer.Serialize(Settings, Json));
            File.Move(temp, FilePath, overwrite: true);
            return null;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return ex.Message;
        }
    }

    [SupportedOSPlatform("windows")]
    public void RememberDevPassword(string host, string password)
    {
        var data = ProtectedData.Protect(Encoding.UTF8.GetBytes(password), Entropy, DataProtectionScope.CurrentUser);
        Settings.ProtectedDevPasswords[host] = Convert.ToBase64String(data);
    }

    public bool ForgetDevPassword(string host) => Settings.ProtectedDevPasswords.Remove(host);

    /// <summary>The remembered password, or null when there is none this Windows user can open.</summary>
    [SupportedOSPlatform("windows")]
    public string? ReadDevPassword(string host)
    {
        if (!Settings.ProtectedDevPasswords.TryGetValue(host, out var stored))
        {
            return null;
        }
        try
        {
            return Encoding.UTF8.GetString(ProtectedData.Unprotect(Convert.FromBase64String(stored), Entropy, DataProtectionScope.CurrentUser));
        }
        catch (Exception ex) when (ex is CryptographicException or FormatException)
        {
            return null;
        }
    }
}
