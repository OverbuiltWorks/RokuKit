using System.Text.RegularExpressions;

namespace RokuKit.Core;

public static partial class RemoteKeyValidator
{
    private static readonly Dictionary<string, string> CanonicalKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        ["Home"] = "Home",
        ["Rev"] = "Rev",
        ["Rewind"] = "Rev",
        ["Fwd"] = "Fwd",
        ["FastForward"] = "Fwd",
        ["Play"] = "Play",
        ["Pause"] = "Play",
        ["Select"] = "Select",
        ["OK"] = "Select",
        ["Left"] = "Left",
        ["Right"] = "Right",
        ["Down"] = "Down",
        ["Up"] = "Up",
        ["Back"] = "Back",
        ["InstantReplay"] = "InstantReplay",
        ["Replay"] = "InstantReplay",
        ["Info"] = "Info",
        ["Options"] = "Options",
        ["Star"] = "Options",
        ["*"] = "Options",
        ["Backspace"] = "Backspace",
        ["Search"] = "Search",
        ["Enter"] = "Enter",
        ["VolumeUp"] = "VolumeUp",
        ["VolumeDown"] = "VolumeDown",
        ["VolumeMute"] = "VolumeMute",
        ["PowerOff"] = "PowerOff",
    };

    // Lit_ + one unreserved ASCII char, or Lit_ + 1-4 percent-encoded bytes (one UTF-8 character). Mirrors runtime/src/device.ts.
    [GeneratedRegex(@"^Lit_(?:[A-Za-z0-9._~-]|(?:%[0-9A-Fa-f]{2}){1,4})$", RegexOptions.CultureInvariant)]
    private static partial Regex LiteralKeyRegex();

    public static bool TryNormalizeEcpKey(string? rawKey, out string canonicalKey)
    {
        var trimmed = (rawKey ?? string.Empty).Trim();
        if (trimmed.Length == 0)
        {
            canonicalKey = string.Empty;
            return false;
        }

        if (CanonicalKeys.TryGetValue(trimmed, out var mapped))
        {
            canonicalKey = mapped;
            return true;
        }

        if (LiteralKeyRegex().IsMatch(trimmed))
        {
            canonicalKey = trimmed;
            return true;
        }

        canonicalKey = string.Empty;
        return false;
    }

    public static bool TryNormalizeSimulatorAction(string? rawKey, out string simAction)
    {
        if (!TryNormalizeEcpKey(rawKey, out var ecp))
        {
            simAction = string.Empty;
            return false;
        }

        simAction = ecp switch
        {
            "Up" => "up",
            "Down" => "down",
            "Left" => "left",
            "Right" => "right",
            "Select" => "select",
            "Back" => "back",
            "Play" => "play",
            "Options" => "options",
            "Info" => "info",
            "InstantReplay" => "replay",
            "Rev" => "rewind",
            "Fwd" => "fastforward",
            "Home" => "home",
            _ => string.Empty,
        };
        return simAction.Length > 0;
    }
}
