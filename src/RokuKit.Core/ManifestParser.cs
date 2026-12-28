using System.Buffers.Binary;

namespace RokuKit.Core;

public sealed record RokuManifest(
    string Title,
    string MajorVersion,
    string MinorVersion,
    string BuildVersion,
    string UiResolutions,
    bool SupportsInputLaunch,
    IReadOnlyDictionary<string, string> Entries);

public sealed record ImageHeaderInfo(string Format, int Width, int Height);

public sealed record StaticManifestAudit(
    bool IsValid,
    IReadOnlyList<string> MissingKeys,
    IReadOnlyList<string> Errors);

public static class ManifestParser
{
    public const int MaxManifestBytes = 1024 * 1024;

    public static readonly string[] RequiredKeys =
    [
        "title",
        "major_version",
        "minor_version",
        "build_version",
        "ui_resolutions",
        "mm_icon_focus_hd",
        "mm_icon_focus_fhd",
        "splash_screen_hd",
        "splash_screen_fhd",
    ];

    public static RokuManifest ParseText(string manifestText)
    {
        var entries = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        using var reader = new StringReader(manifestText ?? string.Empty);
        string? line;
        while ((line = reader.ReadLine()) is not null)
        {
            var trimmed = line.Trim();
            if (trimmed.Length == 0 || trimmed.StartsWith('#'))
            {
                continue;
            }
            var eq = trimmed.IndexOf('=');
            if (eq <= 0)
            {
                continue;
            }
            var key = trimmed[..eq].Trim().TrimStart('\uFEFF');
            var val = trimmed[(eq + 1)..].Trim();
            entries[key] = val;
        }

        entries.TryGetValue("title", out var title);
        entries.TryGetValue("major_version", out var major);
        entries.TryGetValue("minor_version", out var minor);
        entries.TryGetValue("build_version", out var build);
        entries.TryGetValue("ui_resolutions", out var res);
        entries.TryGetValue("supports_input_launch", out var deepLink);

        return new RokuManifest(
            Title: title ?? string.Empty,
            MajorVersion: major ?? string.Empty,
            MinorVersion: minor ?? string.Empty,
            BuildVersion: build ?? string.Empty,
            UiResolutions: res ?? string.Empty,
            SupportsInputLaunch: string.Equals(deepLink, "1", StringComparison.Ordinal),
            Entries: entries);
    }

    public static RokuManifest ParseFile(string manifestPath)
    {
        if (!File.Exists(manifestPath))
        {
            throw new FileNotFoundException("Manifest file not found.", manifestPath);
        }
        var info = new FileInfo(manifestPath);
        if (info.Length > MaxManifestBytes)
        {
            throw new InvalidDataException($"Manifest exceeds the {MaxManifestBytes / 1024} KB safety limit.");
        }
        // File.ReadAllText strips a UTF-8 BOM automatically
        return ParseText(File.ReadAllText(manifestPath));
    }

    public static StaticManifestAudit Audit(RokuManifest manifest)
    {
        var missing = new List<string>();
        var errors = new List<string>();

        foreach (var key in RequiredKeys)
        {
            if (!manifest.Entries.TryGetValue(key, out var val) || string.IsNullOrWhiteSpace(val))
            {
                missing.Add(key);
            }
        }

        if (missing.Count > 0)
        {
            errors.Add($"Missing required manifest keys: {string.Join(", ", missing)}");
        }

        if (!int.TryParse(manifest.MajorVersion, out var maj) || maj < 0)
        {
            errors.Add("major_version must be a non-negative integer.");
        }
        if (!int.TryParse(manifest.MinorVersion, out var min) || min < 0)
        {
            errors.Add("minor_version must be a non-negative integer.");
        }
        if (!int.TryParse(manifest.BuildVersion, out var bld) || bld < 0)
        {
            errors.Add("build_version must be a non-negative integer.");
        }

        if (!manifest.SupportsInputLaunch)
        {
            errors.Add("supports_input_launch=1 is required for Roku deep linking.");
        }

        return new StaticManifestAudit(errors.Count == 0, missing, errors);
    }

    public static ImageHeaderInfo? TryReadImageHeader(ReadOnlySpan<byte> bytes)
    {
        if (bytes.Length < 24)
        {
            return null;
        }

        // PNG signature + IHDR chunk
        if (bytes[0] == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4E && bytes[3] == 0x47
            && bytes[4] == 0x0D && bytes[5] == 0x0A && bytes[6] == 0x1A && bytes[7] == 0x0A)
        {
            // First chunk must be IHDR; reject zero or >int.MaxValue dimensions (would overflow to negative ints)
            if (bytes[12] != (byte)'I' || bytes[13] != (byte)'H' || bytes[14] != (byte)'D' || bytes[15] != (byte)'R')
            {
                return null;
            }
            var rawWidth = BinaryPrimitives.ReadUInt32BigEndian(bytes.Slice(16, 4));
            var rawHeight = BinaryPrimitives.ReadUInt32BigEndian(bytes.Slice(20, 4));
            if (rawWidth == 0 || rawHeight == 0 || rawWidth > int.MaxValue || rawHeight > int.MaxValue)
            {
                return null;
            }
            return new ImageHeaderInfo("png", (int)rawWidth, (int)rawHeight);
        }

        // JPEG SOF marker scan (bounded segment count; stops on EOI/SOS so scan entropy data is never misparsed)
        if (bytes[0] == 0xFF && bytes[1] == 0xD8)
        {
            const int maxJpegSegments = 4096;
            var offset = 2;
            for (var seg = 0; seg < maxJpegSegments && offset + 4 <= bytes.Length; seg++)
            {
                if (bytes[offset] != 0xFF)
                {
                    return null;
                }
                var marker = bytes[offset + 1];
                if (marker == 0xFF)
                {
                    offset++;
                    continue;
                }
                if (marker == 0x01 || marker == 0xD8 || (marker >= 0xD0 && marker <= 0xD7))
                {
                    offset += 2;
                    continue;
                }
                if (marker == 0xD9 || marker == 0xDA)
                {
                    return null; // EOI / Start-of-Scan reached before any SOF
                }
                var segLen = BinaryPrimitives.ReadUInt16BigEndian(bytes.Slice(offset + 2, 2));
                if (segLen < 2)
                {
                    return null;
                }
                var isSof = (marker >= 0xC0 && marker <= 0xC3)
                    || (marker >= 0xC5 && marker <= 0xC7)
                    || (marker >= 0xC9 && marker <= 0xCB)
                    || (marker >= 0xCD && marker <= 0xCF);
                if (isSof)
                {
                    if (segLen < 7 || offset + 9 > bytes.Length)
                    {
                        return null;
                    }
                    var height = BinaryPrimitives.ReadUInt16BigEndian(bytes.Slice(offset + 5, 2));
                    var width = BinaryPrimitives.ReadUInt16BigEndian(bytes.Slice(offset + 7, 2));
                    if (width == 0 || height == 0)
                    {
                        return null;
                    }
                    return new ImageHeaderInfo("jpeg", width, height);
                }
                offset += 2 + segLen;
            }
        }

        return null;
    }
}
