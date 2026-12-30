using System.Net;
using System.Net.Sockets;
using System.Text.RegularExpressions;

namespace RokuKit.Core;

public sealed record HostValidationResult(bool IsAllowed, string NormalizedHost, string? ErrorMessage);

public static partial class LanHostValidator
{
    private static readonly char[] ForbiddenHostChars = ['/', '\\', '?', '#', '@', '%', ' ', '\t', '\r', '\n', '\0'];

    [GeneratedRegex(@"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex LocalMdnsRegex();

    public static HostValidationResult Validate(string? rawHost)
    {
        var host = (rawHost ?? string.Empty).Trim();
        if (host.Length == 0)
        {
            return new HostValidationResult(false, string.Empty, "Device host or LAN IP is required.");
        }

        if (host.Length > 253 || host.IndexOfAny(ForbiddenHostChars) >= 0)
        {
            return new HostValidationResult(false, string.Empty, "Host contains invalid characters.");
        }

        var lower = host.ToLowerInvariant();
        if (lower is "localhost" or "::1" or "[::1]")
        {
            return new HostValidationResult(true, lower == "[::1]" ? "::1" : lower, null);
        }

        if (lower is "169.254.169.254" or "metadata.google.internal" or "metadata" || lower.EndsWith(".internal", StringComparison.Ordinal))
        {
            return new HostValidationResult(false, string.Empty, "Blocked cloud metadata or internal control endpoint.");
        }

        if (IPAddress.TryParse(host, out var ip))
        {
            if (ip.AddressFamily == AddressFamily.InterNetworkV6 && ip.IsIPv4MappedToIPv6)
            {
                // ::ffff:a.b.c.d is validated (and normalized) as the embedded IPv4 address
                ip = ip.MapToIPv4();
            }

            if (ip.AddressFamily == AddressFamily.InterNetwork)
            {
                return ValidateIpv4(ip);
            }

            if (ip.AddressFamily == AddressFamily.InterNetworkV6)
            {
                var bytes = ip.GetAddressBytes();
                var isUniqueLocal = (bytes[0] & 0xFE) == 0xFC;
                if (IPAddress.IsLoopback(ip) || isUniqueLocal)
                {
                    return new HostValidationResult(true, ip.ToString(), null);
                }
                return new HostValidationResult(false, string.Empty, $"Refusing non-LAN IPv6 address ({ip}).");
            }
        }

        if (LocalMdnsRegex().IsMatch(host))
        {
            return new HostValidationResult(true, lower, null);
        }

        return new HostValidationResult(
            false,
            string.Empty,
            "Only RFC1918 LAN IPs (192.168.x.x, 10.x.x.x, 172.16-31.x.x), localhost, or *.local hosts are allowed.");
    }

    /// <summary>
    /// The address to connect to. A *.local name is looked up and refused when any of its addresses lies outside the local network, so a
    /// name cannot lead somewhere else between the check and the connection.
    /// </summary>
    public static async Task<IPAddress> ResolveAsync(string? rawHost, CancellationToken ct = default)
    {
        var check = Validate(rawHost);
        if (!check.IsAllowed)
        {
            throw new InvalidOperationException(check.ErrorMessage ?? "Host is not allowed.");
        }
        if (IPAddress.TryParse(check.NormalizedHost, out var ip))
        {
            return ip;
        }
        IPAddress[] found;
        try
        {
            found = await Dns.GetHostAddressesAsync(check.NormalizedHost, ct).ConfigureAwait(false);
        }
        catch (SocketException ex)
        {
            throw new InvalidOperationException($"Could not find {check.NormalizedHost} in this network: {ex.Message}", ex);
        }
        return PickChecked(check.NormalizedHost, found);
    }

    internal static IPAddress PickChecked(string host, IReadOnlyList<IPAddress> found)
    {
        // mDNS often adds the device's link-local IPv6 address next to its real one; that one is ignored, not trusted.
        var usable = found.Where(a => !a.IsIPv6LinkLocal).ToList();
        if (usable.Count == 0)
        {
            throw new InvalidOperationException($"Could not find {host} in this network.");
        }
        if (usable.FirstOrDefault(a => !Validate(a.ToString()).IsAllowed) is { } bad)
        {
            throw new InvalidOperationException($"Refusing {host}: it leads to {bad}, which is not in the local network.");
        }
        return usable.FirstOrDefault(a => a.AddressFamily == AddressFamily.InterNetwork) ?? usable[0];
    }

    private static HostValidationResult ValidateIpv4(IPAddress ip)
    {
        var b = ip.GetAddressBytes();
        if (b[0] == 169 && b[1] == 254)
        {
            return new HostValidationResult(false, string.Empty, "Refusing link-local/metadata IP range (169.254.0.0/16).");
        }
        if (b[0] == 0)
        {
            return new HostValidationResult(false, string.Empty, "Refusing unspecified IP range (0.0.0.0/8).");
        }
        var isAllowedV4 =
            b[0] == 127
            || b[0] == 10
            || (b[0] == 172 && b[1] >= 16 && b[1] <= 31)
            || (b[0] == 192 && b[1] == 168);

        return isAllowedV4
            ? new HostValidationResult(true, ip.ToString(), null)
            : new HostValidationResult(false, string.Empty, $"Refusing public or non-LAN IP address ({ip}).");
    }

    public static bool IsValidPort(int port) => port is >= 1 and <= 65535;
}
