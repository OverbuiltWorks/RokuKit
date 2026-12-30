using System.Text.RegularExpressions;

namespace RokuKit.Core;

/// <summary>
/// Takes colour codes, serial numbers, MAC addresses, ids and credentials out of a Roku's log before it is shown, because logs get pasted
/// into bug reports. The same rules as <c>redactSecrets</c> in runtime/src/security.ts.
/// </summary>
public static partial class DeviceLogSanitizer
{
    [GeneratedRegex(@"\x1b\[[0-9;?]*[A-Za-z]", RegexOptions.CultureInvariant)]
    private static partial Regex AnsiRegex();

    [GeneratedRegex(@"[\x00-\x08\x0b-\x1f\x7f]", RegexOptions.CultureInvariant)]
    private static partial Regex ControlRegex();

    [GeneratedRegex(@"<(serial-number|device-id|advertising-id|wifi-mac|ethernet-mac|udn|user-device-name|user-device-location|friendly-device-name|default-device-name|keyed-developer-id|network-name|ssid|clientid|esn)(?:\s[^>]*)?>[^<]*</\1>", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex SensitiveTagRegex();

    [GeneratedRegex(@"(Authorization\s*:\s*)(Digest|Basic|Bearer)\s+[^\r\n]*", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex AuthorizationRegex();

    [GeneratedRegex(@"uuid:roku:ecp:[A-Za-z0-9-]+", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex UsnRegex();

    public static string Clean(string line)
    {
        line = ControlRegex().Replace(AnsiRegex().Replace(line, string.Empty), string.Empty);
        line = SensitiveTagRegex().Replace(line, "<$1>[REDACTED]</$1>");
        line = AuthorizationRegex().Replace(line, "$1$2 [REDACTED]");
        return UsnRegex().Replace(line, "uuid:roku:ecp:[REDACTED]");
    }
}
