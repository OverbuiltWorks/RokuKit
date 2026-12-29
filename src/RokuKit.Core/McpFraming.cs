using System.Text.Json;

namespace RokuKit.Core;

public sealed record McpFrameValidation(bool IsValid, string? Method, string? ErrorMessage);

public static class McpFraming
{
    public const int MaxLineBytes = 2 * 1024 * 1024;

    public static readonly string[] ExposedTools =
    [
        "build_channel",
        "cert_check",
        "run_tests",
        "run_channel_script",
        "party_test",
        "device_info",
        "device_install",
        "device_keypress",
        "device_logs",
    ];

    /// <summary>
    /// Combines one or more workspace/project directories into a deduplicated <c>ROKUKIT_MCP_ROOTS</c> string
    /// (delimited by <see cref="Path.PathSeparator"/>). Drops directories already covered by an earlier root and
    /// trims redundant trailing separators while preserving drive roots (e.g. <c>C:\</c>).
    /// </summary>
    public static string CombineAllowedRoots(params string?[] candidateDirs)
    {
        var normalized = new List<string>();
        foreach (var raw in candidateDirs)
        {
            if (string.IsNullOrWhiteSpace(raw))
            {
                continue;
            }
            var full = Path.GetFullPath(raw.Trim());
            var root = Path.GetPathRoot(full);
            var clean = string.Equals(full, root, StringComparison.OrdinalIgnoreCase)
                ? full
                : full.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);

            var alreadyCovered = normalized.Any(existing =>
            {
                var rel = Path.GetRelativePath(existing, clean);
                return rel.Length == 0
                    || rel == "."
                    || (rel != ".."
                        && !rel.StartsWith($"..{Path.DirectorySeparatorChar}", StringComparison.Ordinal)
                        && !rel.StartsWith("../", StringComparison.Ordinal)
                        && !Path.IsPathRooted(rel));
            });
            if (!alreadyCovered)
            {
                normalized.Add(clean);
            }
        }
        return string.Join(Path.PathSeparator, normalized);
    }

    /// <summary>
    /// Builds an MCP client config. When <paramref name="allowedRoots"/> is provided it is emitted as the
    /// ROKUKIT_MCP_ROOTS environment variable, which limits every tool path argument to those directories.
    /// </summary>
    public static string BuildClientConfigJson(string cliJsPath, string nodeExecutable = "node", string? allowedRoots = null)
    {
        object server = string.IsNullOrWhiteSpace(allowedRoots)
            ? new { command = nodeExecutable, args = new[] { cliJsPath, "mcp" } }
            : new
            {
                command = nodeExecutable,
                args = new[] { cliJsPath, "mcp" },
                env = new Dictionary<string, string> { ["ROKUKIT_MCP_ROOTS"] = allowedRoots },
            };
        var payload = new
        {
            mcpServers = new Dictionary<string, object>
            {
                ["rokukit"] = server,
            },
        };
        return JsonSerializer.Serialize(payload, new JsonSerializerOptions { WriteIndented = true });
    }

    public static string FormatJsonRpcLine(string method, object? id = null, object? parameters = null)
    {
        var dict = new Dictionary<string, object?>
        {
            ["jsonrpc"] = "2.0",
            ["method"] = method,
        };
        if (id is not null)
        {
            dict["id"] = id;
        }
        if (parameters is not null)
        {
            dict["params"] = parameters;
        }
        return JsonSerializer.Serialize(dict) + "\n";
    }

    public static McpFrameValidation ValidateFrameLine(string line)
    {
        if (string.IsNullOrWhiteSpace(line))
        {
            return new McpFrameValidation(false, null, "Empty JSON-RPC frame.");
        }
        if (System.Text.Encoding.UTF8.GetByteCount(line) > MaxLineBytes)
        {
            return new McpFrameValidation(false, null, "Frame exceeds 2 MB safety limit.");
        }
        var trimmed = line.Trim();
        if (!trimmed.StartsWith('{') || !trimmed.EndsWith('}'))
        {
            return new McpFrameValidation(false, null, "Frame contains stray non-JSON bytes.");
        }

        try
        {
            using var doc = JsonDocument.Parse(trimmed);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                return new McpFrameValidation(false, null, "Frame must be a single JSON object.");
            }
            if (!root.TryGetProperty("jsonrpc", out var ver) || ver.ValueKind != JsonValueKind.String || ver.GetString() != "2.0")
            {
                return new McpFrameValidation(false, null, "Missing or invalid jsonrpc='2.0' field.");
            }
            var method = root.TryGetProperty("method", out var m) && m.ValueKind == JsonValueKind.String
                ? m.GetString()
                : null;
            var hasResultOrError = root.TryGetProperty("result", out _) || root.TryGetProperty("error", out _);
            if (method is null && !hasResultOrError)
            {
                return new McpFrameValidation(false, null, "Frame must contain method, result, or error.");
            }
            return new McpFrameValidation(true, method, null);
        }
        catch (JsonException ex)
        {
            return new McpFrameValidation(false, null, $"Invalid JSON frame: {ex.Message}");
        }
    }
}
