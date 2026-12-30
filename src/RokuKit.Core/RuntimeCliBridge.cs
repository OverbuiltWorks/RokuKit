using System.Collections.Concurrent;
using System.ComponentModel;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace RokuKit.Core;

/// <summary>
/// Spawns the Node runtime CLI (<c>runtime/dist/cli.js</c>) and parses its <c>--json</c> output.
/// Security properties:
///  - arguments go through <see cref="ProcessStartInfo.ArgumentList"/> (no shell, no string concatenation) and every
///    option value uses the <c>--name=value</c> form so a value beginning with "--" can never be parsed as a flag;
///  - developer / signing passwords travel only in the child's environment block, never on argv;
///  - stdout / stderr are read with hard caps; the child's stdin is closed immediately;
///  - on timeout, cancellation, or <see cref="Dispose"/> the entire child process tree is killed, and on Windows every
///    child is placed in a kill-on-close Job Object so no orphan survives even if the host app crashes.
/// </summary>
public sealed partial class RuntimeCliBridge : IDisposable
{
    public const int MaxStdoutChars = 32 * 1024 * 1024;
    public const int MaxStderrChars = 1024 * 1024;

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
    };

    private readonly ConcurrentDictionary<int, Process> _running = new();
    private readonly CancellationTokenSource _lifetime = new();
    private bool _disposed;

    public string NodeExecutable { get; }
    public string CliScriptPath { get; }

    /// <summary>Optional override for every command timeout (used by tests / slow machines).</summary>
    public TimeSpan? TimeoutOverride { get; set; }

    /// <summary>Number of CLI child processes currently running.</summary>
    public int RunningProcessCount => _running.Count;

    public RuntimeCliBridge(string? cliScriptPath = null, string? nodeExecutable = null)
    {
        CliScriptPath = !string.IsNullOrWhiteSpace(cliScriptPath)
            ? Path.GetFullPath(cliScriptPath)
            : ResolveCliScriptPath();
        NodeExecutable = !string.IsNullOrWhiteSpace(nodeExecutable)
            ? nodeExecutable
            : ResolveNodeExecutable();
    }

    [GeneratedRegex(@"^[A-Za-z0-9._-]{1,64}$", RegexOptions.CultureInvariant)]
    private static partial Regex UsernameRegex();

    [GeneratedRegex(@"[^A-Za-z0-9 _.-]", RegexOptions.CultureInvariant)]
    private static partial Regex AppNameStripRegex();

    public static string ResolveCliScriptPath(string? startDirectory = null)
    {
        var roots = new[]
        {
            startDirectory ?? AppContext.BaseDirectory,
            Directory.GetCurrentDirectory(),
        };

        foreach (var root in roots.Where(r => !string.IsNullOrWhiteSpace(r)))
        {
            var dir = new DirectoryInfo(Path.GetFullPath(root));
            while (dir is not null)
            {
                var candidate = Path.Combine(dir.FullName, "runtime", "dist", "cli.js");
                if (File.Exists(candidate))
                {
                    return candidate;
                }
                dir = dir.Parent;
            }
        }

        return Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "runtime", "dist", "cli.js"));
    }

    public static string? ResolveDefaultSampleChannel(string? startDirectory = null)
    {
        var roots = new[]
        {
            startDirectory ?? AppContext.BaseDirectory,
            Directory.GetCurrentDirectory(),
        };

        foreach (var root in roots.Where(r => !string.IsNullOrWhiteSpace(r)))
        {
            var dir = new DirectoryInfo(Path.GetFullPath(root));
            while (dir is not null)
            {
                var candidate = Path.Combine(dir.FullName, "samples", "hello-channel");
                if (File.Exists(Path.Combine(candidate, "manifest")))
                {
                    return candidate;
                }
                dir = dir.Parent;
            }
        }

        return null;
    }

    public static string ResolveNodeExecutable(string? startDirectory = null)
    {
        var baseDir = startDirectory ?? AppContext.BaseDirectory;
        var exeName = OperatingSystem.IsWindows() ? "node.exe" : "node";

        // 1. Optional bundled portable Node runtime next to RokuKit.App.exe
        foreach (var bundled in new[]
        {
            Path.Combine(baseDir, "node", exeName),
            Path.Combine(baseDir, exeName),
        })
        {
            if (File.Exists(bundled))
            {
                return bundled;
            }
        }

        // 2. Active Node on PATH (honors nvm / fnm / volta / scoop / standard PATH installs)
        var onPath = FindExecutableOnPath(exeName);
        if (onPath is not null)
        {
            return onPath;
        }

        // 3. Standard Windows Node.js installer locations
        if (OperatingSystem.IsWindows())
        {
            var candidates = new[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "nodejs", "node.exe"),
            };
            foreach (var c in candidates)
            {
                if (!string.IsNullOrWhiteSpace(c) && File.Exists(c))
                {
                    return c;
                }
            }
        }

        return "node";
    }

    public static bool IsNodeAvailable(string? nodeExecutable = null)
    {
        var candidate = string.IsNullOrWhiteSpace(nodeExecutable) ? ResolveNodeExecutable() : nodeExecutable;
        if (Path.IsPathRooted(candidate))
        {
            return File.Exists(candidate);
        }
        return FindExecutableOnPath(OperatingSystem.IsWindows() && !candidate.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
            ? $"{candidate}.exe"
            : candidate) is not null;
    }

    private static string? FindExecutableOnPath(string fileName)
    {
        var pathEnv = Environment.GetEnvironmentVariable("PATH");
        if (string.IsNullOrWhiteSpace(pathEnv))
        {
            return null;
        }
        foreach (var rawDir in pathEnv.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var dir = rawDir.Trim('"');
            if (string.IsNullOrWhiteSpace(dir))
            {
                continue;
            }
            try
            {
                var full = Path.Combine(dir, fileName);
                if (File.Exists(full))
                {
                    return full;
                }
            }
            catch
            {
                // skip malformed PATH entries
            }
        }
        return null;
    }

    /// <summary>Builds a <c>--name=value</c> argument; rejects control characters that could split argv.</summary>
    public static string Opt(string name, string value)
    {
        if (value.IndexOfAny(['\0', '\r', '\n']) >= 0)
        {
            throw new ArgumentException($"Value for --{name} contains control characters.", nameof(value));
        }
        return $"--{name}={value}";
    }

    /// <summary>Absolute path for positional arguments, so a path can never start with "--".</summary>
    private static string FullPathArg(string path, string label)
    {
        if (string.IsNullOrWhiteSpace(path))
        {
            throw new ArgumentException($"{label} is required.", label);
        }
        if (path.IndexOfAny(['\0', '\r', '\n']) >= 0)
        {
            throw new ArgumentException($"{label} contains control characters.", label);
        }
        return Path.GetFullPath(path);
    }

    private static string? ValidateUsername(string username)
        => UsernameRegex().IsMatch(username ?? string.Empty) ? null : "Developer username may only contain letters, digits, '.', '_' and '-'.";

    public static string SanitizeAppName(string? appName)
    {
        var clean = AppNameStripRegex().Replace(appName ?? string.Empty, string.Empty).Trim();
        if (clean.Length > 64)
        {
            clean = clean[..64];
        }
        return clean.Length == 0 ? "RokuChannel" : clean;
    }

    public Task<BuildResultDto> BuildChannelAsync(string projectDir, string? outZip = null, CancellationToken ct = default)
    {
        var args = new List<string> { "build", FullPathArg(projectDir, nameof(projectDir)), "--json" };
        if (!string.IsNullOrWhiteSpace(outZip))
        {
            args.Add(Opt("out", Path.GetFullPath(outZip)));
        }
        return RunJsonAsync<BuildResultDto>(args, null, TimeSpan.FromSeconds(90), ct);
    }

    public Task<CheckResultDto> CertCheckAsync(string projectDir, CancellationToken ct = default)
    {
        return RunJsonAsync<CheckResultDto>(["check", FullPathArg(projectDir, nameof(projectDir)), "--json"], null, TimeSpan.FromSeconds(90), ct);
    }

    public Task<TestRunResultDto> RunTestsAsync(string projectDir, CancellationToken ct = default)
    {
        return RunJsonAsync<TestRunResultDto>(["test", FullPathArg(projectDir, nameof(projectDir)), "--json"], null, TimeSpan.FromSeconds(120), ct);
    }

    /// <summary>A contact sheet holds one frame per key; more than this would be too small to read.</summary>
    public const int MaxContactSheetKeys = 23;

    private static Dictionary<string, object> Screenshot(string name) => new() { ["action"] = "screenshot", ["name"] = name };

    /// <summary>Path of a channel's party script, or null when it has none.</summary>
    public static string? FindPartyScript(string projectDir)
    {
        var path = Path.Combine(FullPathArg(projectDir, nameof(projectDir)), "tests", "party.json");
        return File.Exists(path) ? path : null;
    }

    /// <summary>Plays the channel with virtual phones as its party script says. Only this computer is reachable.</summary>
    public Task<PartyRunResultDto> RunPartyTestAsync(string projectDir, string scriptPath, string outDir, CancellationToken ct = default)
    {
        var args = new List<string>
        {
            "party-test",
            FullPathArg(projectDir, nameof(projectDir)),
            Opt("script", FullPathArg(scriptPath, nameof(scriptPath))),
            Opt("out-dir", FullPathArg(outDir, nameof(outDir))),
            "--json",
        };
        return RunJsonAsync<PartyRunResultDto>(args, null, TimeSpan.FromMinutes(10), ct);
    }

    public Task<SimRunResultDto> RunSimulationAsync(
        string projectDir,
        IReadOnlyList<string> keySequence,
        string outDir,
        int width = 1280,
        int height = 720,
        bool contactSheet = false,
        CancellationToken ct = default,
        (string ContentId, string MediaType)? deepLink = null)
        => RunSimulationAsync(projectDir, [.. keySequence.Select(k => new SimAction(k))], outDir, width, height, contactSheet, ct, deepLink);

    public async Task<SimRunResultDto> RunSimulationAsync(
        string projectDir,
        IReadOnlyList<SimAction> actions,
        string outDir,
        int width = 1280,
        int height = 720,
        bool contactSheet = false,
        CancellationToken ct = default,
        (string ContentId, string MediaType)? deepLink = null)
    {
        var steps = new List<Dictionary<string, object>>();
        if (deepLink is { } dl)
        {
            steps.Add(new Dictionary<string, object>
            {
                ["action"] = "deeplink",
                ["contentId"] = dl.ContentId,
                ["mediaType"] = dl.MediaType,
            });
        }
        foreach (var item in actions.Take(contactSheet ? MaxContactSheetKeys : 450))
        {
            SimAction? step = item.Action == "deeplink" ? item
                : RemoteKeyValidator.TryNormalizeSimulatorAction(item.Action, out var key) ? new SimAction(key)
                : null;
            if (step is null)
            {
                continue;
            }
            if (contactSheet)
            {
                steps.Add(Screenshot($"{steps.Count / 2 + 1:00}-before-{step.Action}.png"));
            }
            steps.Add(step.ToStep());
        }
        steps.Add(Screenshot("live-frame.png"));

        var fullOutDir = FullPathArg(outDir, nameof(outDir));
        Directory.CreateDirectory(fullOutDir);
        var tempScript = Path.Combine(Path.GetTempPath(), $"rokukit-sim-{Guid.NewGuid():N}.json");
        try
        {
            await File.WriteAllTextAsync(tempScript, JsonSerializer.Serialize(steps), ct);
            var args = new List<string>
            {
                "run",
                FullPathArg(projectDir, nameof(projectDir)),
                Opt("script", tempScript),
                Opt("out-dir", fullOutDir),
                Opt("width", Math.Clamp(width, 320, 1920).ToString(System.Globalization.CultureInfo.InvariantCulture)),
                Opt("height", Math.Clamp(height, 180, 1080).ToString(System.Globalization.CultureInfo.InvariantCulture)),
                "--json",
            };
            if (contactSheet)
            {
                args.Add("--contact-sheet");
            }
            return await RunJsonAsync<SimRunResultDto>(args, null, TimeSpan.FromSeconds(60), ct);
        }
        finally
        {
            try
            {
                if (File.Exists(tempScript))
                {
                    File.Delete(tempScript);
                }
            }
            catch
            {
                // best effort temp cleanup
            }
        }
    }

    /// <summary>Finds Rokus in the local network, with their names, models and developer mode, for the Studio's device cards.</summary>
    public Task<DiscoverResultDto> DiscoverDevicesAsync(int timeoutMs = 2000, CancellationToken ct = default)
    {
        return RunJsonAsync<DiscoverResultDto>(
            ["device", "discover", Opt("timeout", Math.Clamp(timeoutMs, 300, 10000).ToString(System.Globalization.CultureInfo.InvariantCulture)), "--details", "--local-names", "--json"],
            null,
            TimeSpan.FromSeconds(20),
            ct);
    }

    public Task<DeviceInfoDto> GetDeviceInfoAsync(string host, int port = 8060, CancellationToken ct = default)
    {
        var validation = LanHostValidator.Validate(host);
        if (!validation.IsAllowed || !LanHostValidator.IsValidPort(port))
        {
            return Task.FromResult(new DeviceInfoDto { Ok = false, Host = host, Port = port, Error = validation.ErrorMessage ?? "Invalid port." });
        }
        return RunJsonAsync<DeviceInfoDto>(
            ["device", "info", Opt("host", validation.NormalizedHost), Opt("port", port.ToString(System.Globalization.CultureInfo.InvariantCulture)), "--local-names", "--json"],
            null,
            TimeSpan.FromSeconds(15),
            ct);
    }

    public Task<DeviceActionDto> SendDeviceKeypressAsync(string host, string key, int port = 8060, CancellationToken ct = default)
    {
        var validation = LanHostValidator.Validate(host);
        if (!validation.IsAllowed || !LanHostValidator.IsValidPort(port))
        {
            return Task.FromResult(new DeviceActionDto { Ok = false, Action = "keypress", Host = host, Error = validation.ErrorMessage ?? "Invalid port." });
        }
        if (!RemoteKeyValidator.TryNormalizeEcpKey(key, out var safeKey))
        {
            return Task.FromResult(new DeviceActionDto { Ok = false, Action = "keypress", Host = host, Error = "Unsupported remote key." });
        }
        return RunJsonAsync<DeviceActionDto>(
            ["device", "keypress", Opt("host", validation.NormalizedHost), Opt("port", port.ToString(System.Globalization.CultureInfo.InvariantCulture)), Opt("key", safeKey), "--json"],
            null,
            TimeSpan.FromSeconds(15),
            ct);
    }

    public Task<DeviceActionDto> InstallZipAsync(
        string host,
        string zipPath,
        string devPassword,
        int port = 80,
        string username = "rokudev",
        CancellationToken ct = default)
    {
        var validation = LanHostValidator.Validate(host);
        var error = !validation.IsAllowed ? validation.ErrorMessage
            : !LanHostValidator.IsValidPort(port) ? "Invalid port."
            : ValidateUsername(username);
        if (error is not null)
        {
            return Task.FromResult(new DeviceActionDto { Ok = false, Action = "install", Host = host, Error = error });
        }
        var env = new Dictionary<string, string> { ["ROKUKIT_DEV_PASSWORD"] = devPassword };
        return RunJsonAsync<DeviceActionDto>(
            ["device", "install", Opt("host", validation.NormalizedHost), Opt("port", port.ToString(System.Globalization.CultureInfo.InvariantCulture)), Opt("user", username), Opt("zip", FullPathArg(zipPath, nameof(zipPath))), "--json"],
            env,
            TimeSpan.FromSeconds(60),
            ct,
            [devPassword]);
    }

    public Task<DeviceActionDto> CaptureDeviceScreenshotAsync(
        string host,
        string outPath,
        string devPassword,
        int port = 80,
        string username = "rokudev",
        CancellationToken ct = default)
    {
        var validation = LanHostValidator.Validate(host);
        var error = !validation.IsAllowed ? validation.ErrorMessage
            : !LanHostValidator.IsValidPort(port) ? "Invalid port."
            : ValidateUsername(username);
        if (error is not null)
        {
            return Task.FromResult(new DeviceActionDto { Ok = false, Action = "screenshot", Host = host, Error = error });
        }
        var env = new Dictionary<string, string> { ["ROKUKIT_DEV_PASSWORD"] = devPassword };
        return RunJsonAsync<DeviceActionDto>(
            ["device", "screenshot", Opt("host", validation.NormalizedHost), Opt("port", port.ToString(System.Globalization.CultureInfo.InvariantCulture)), Opt("user", username), Opt("out", FullPathArg(outPath, nameof(outPath))), "--json"],
            env,
            TimeSpan.FromSeconds(40),
            ct,
            [devPassword]);
    }

    public Task<DeviceActionDto> PackageSignedAsync(
        string host,
        string appName,
        string outPath,
        string devPassword,
        string signingPassword,
        int port = 80,
        string username = "rokudev",
        CancellationToken ct = default)
    {
        var validation = LanHostValidator.Validate(host);
        var error = !validation.IsAllowed ? validation.ErrorMessage
            : !LanHostValidator.IsValidPort(port) ? "Invalid port."
            : ValidateUsername(username);
        if (error is not null)
        {
            return Task.FromResult(new DeviceActionDto { Ok = false, Action = "package", Host = host, Error = error });
        }
        var env = new Dictionary<string, string>
        {
            ["ROKUKIT_DEV_PASSWORD"] = devPassword,
            ["ROKUKIT_SIGNING_PASSWORD"] = signingPassword,
        };
        return RunJsonAsync<DeviceActionDto>(
            ["device", "package", Opt("host", validation.NormalizedHost), Opt("port", port.ToString(System.Globalization.CultureInfo.InvariantCulture)), Opt("user", username), Opt("app-name", SanitizeAppName(appName)), Opt("out", FullPathArg(outPath, nameof(outPath))), "--json"],
            env,
            TimeSpan.FromSeconds(60),
            ct,
            [devPassword, signingPassword]);
    }

    public Task<DeviceActionDto> ReadTelnetLogsAsync(
        string host,
        int port = 8085,
        int durationMs = 2500,
        int maxLines = 150,
        CancellationToken ct = default)
    {
        var validation = LanHostValidator.Validate(host);
        if (!validation.IsAllowed || !LanHostValidator.IsValidPort(port))
        {
            return Task.FromResult(new DeviceActionDto { Ok = false, Action = "logs", Host = host, Error = validation.ErrorMessage ?? "Invalid port." });
        }
        return RunJsonAsync<DeviceActionDto>(
            [
                "device", "logs",
                Opt("host", validation.NormalizedHost),
                Opt("port", port.ToString(System.Globalization.CultureInfo.InvariantCulture)),
                Opt("duration", Math.Clamp(durationMs, 200, 30000).ToString(System.Globalization.CultureInfo.InvariantCulture)),
                Opt("max-lines", Math.Clamp(maxLines, 1, 2000).ToString(System.Globalization.CultureInfo.InvariantCulture)),
                "--json",
            ],
            null,
            TimeSpan.FromSeconds(45),
            ct);
    }

    /// <summary>Runs an arbitrary CLI command and returns parsed JSON (exposed for diagnostics and tests).</summary>
    public Task<T> RunRawJsonAsync<T>(IReadOnlyList<string> cliArgs, IReadOnlyDictionary<string, string>? extraEnv, TimeSpan timeout, CancellationToken ct = default, IReadOnlyList<string>? secrets = null)
        => RunJsonAsync<T>(cliArgs, extraEnv, timeout, ct, secrets);

    /// <summary>Kills every running CLI process tree (e.g. when the window closes).</summary>
    public void KillAll()
    {
        foreach (var kv in _running)
        {
            TryKillTree(kv.Value);
        }
    }

    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }
        _disposed = true;
        try
        {
            _lifetime.Cancel();
        }
        catch
        {
            // ignore
        }
        KillAll();
        _lifetime.Dispose();
    }

    public static string Redact(string text, IReadOnlyList<string>? secrets)
    {
        if (secrets is null || string.IsNullOrEmpty(text))
        {
            return text;
        }
        foreach (var s in secrets)
        {
            if (!string.IsNullOrEmpty(s) && s.Length >= 2)
            {
                text = text.Replace(s, "[REDACTED]", StringComparison.Ordinal);
            }
        }
        return text;
    }

    private static void TryKillTree(Process process)
    {
        try
        {
            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: true);
            }
        }
        catch
        {
            // ignore kill races (process already gone)
        }
    }

    private static async Task<(string Text, bool Truncated)> ReadBoundedAsync(StreamReader reader, int maxChars, CancellationToken ct)
    {
        var sb = new StringBuilder();
        var buffer = new char[16 * 1024];
        var truncated = false;
        while (true)
        {
            int n;
            try
            {
                n = await reader.ReadAsync(buffer.AsMemory(), ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch (ObjectDisposedException)
            {
                break;
            }
            catch (IOException)
            {
                break;
            }
            if (n == 0)
            {
                break;
            }
            var room = maxChars - sb.Length;
            if (room > 0)
            {
                sb.Append(buffer, 0, Math.Min(n, room));
            }
            if (n > room)
            {
                truncated = true; // keep draining so the child never blocks on a full pipe
            }
        }
        return (sb.ToString(), truncated);
    }

    private async Task<T> RunJsonAsync<T>(
        IReadOnlyList<string> cliArgs,
        IReadOnlyDictionary<string, string>? extraEnv,
        TimeSpan timeout,
        CancellationToken ct,
        IReadOnlyList<string>? secrets = null)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (!File.Exists(CliScriptPath))
        {
            throw new FileNotFoundException($"RokuKit runtime CLI not found at {CliScriptPath}. Build runtime/ first.", CliScriptPath);
        }

        var effectiveTimeout = TimeoutOverride ?? timeout;
        var psi = new ProcessStartInfo
        {
            FileName = NodeExecutable,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            RedirectStandardInput = true,
            CreateNoWindow = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        psi.ArgumentList.Add(CliScriptPath);
        foreach (var arg in cliArgs)
        {
            psi.ArgumentList.Add(arg);
        }
        // Secrets are never inherited from a stale parent environment; only set when explicitly provided.
        psi.Environment.Remove("ROKUKIT_DEV_PASSWORD");
        psi.Environment.Remove("ROKUKIT_SIGNING_PASSWORD");
        if (extraEnv is not null)
        {
            foreach (var kv in extraEnv)
            {
                psi.Environment[kv.Key] = kv.Value;
            }
        }

        using var process = new Process { StartInfo = psi };
        try
        {
            process.Start();
        }
        catch (Win32Exception ex) when (ex.NativeErrorCode is 2 or 3)
        {
            throw new InvalidOperationException(
                $"Node.js was not found ('{NodeExecutable}'). Install Node.js 20+ from https://nodejs.org, ensure 'node' is on your PATH, and restart RokuKit.",
                ex);
        }
        WindowsJobObject.TryAssign(process);
        _running[process.Id] = process;

        try
        {
            try
            {
                process.StandardInput.Close();
            }
            catch
            {
                // ignore: child may have exited already
            }

            using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ct, _lifetime.Token);
            linkedCts.CancelAfter(effectiveTimeout);

            var stdoutTask = ReadBoundedAsync(process.StandardOutput, MaxStdoutChars, linkedCts.Token);
            var stderrTask = ReadBoundedAsync(process.StandardError, MaxStderrChars, linkedCts.Token);

            try
            {
                await process.WaitForExitAsync(linkedCts.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                TryKillTree(process);
                try
                {
                    process.WaitForExit(5000);
                }
                catch
                {
                    // ignore
                }
                try
                {
                    await Task.WhenAll(stdoutTask, stderrTask).WaitAsync(TimeSpan.FromSeconds(3)).ConfigureAwait(false);
                }
                catch (TimeoutException)
                {
                    // Do not deadlock teardown if a detached handle outlived the killed process tree
                }
                if (ct.IsCancellationRequested || _lifetime.IsCancellationRequested)
                {
                    throw new OperationCanceledException("RokuKit CLI command was cancelled.", ct);
                }
                throw new TimeoutException($"RokuKit CLI command timed out after {effectiveTimeout.TotalSeconds:0.#} s and was terminated.");
            }

            var (stdoutRaw, stdoutTruncated) = await stdoutTask.ConfigureAwait(false);
            var (stderrRaw, _) = await stderrTask.ConfigureAwait(false);
            var stdout = stdoutRaw.Trim();
            var stderr = Redact(stderrRaw.Trim(), secrets);

            if (stdoutTruncated)
            {
                throw new InvalidOperationException($"RokuKit CLI output exceeded the {MaxStdoutChars / (1024 * 1024)} MB safety limit.");
            }

            if (string.IsNullOrWhiteSpace(stdout))
            {
                throw new InvalidOperationException(
                    string.IsNullOrWhiteSpace(stderr)
                        ? $"RokuKit CLI exited with code {process.ExitCode} and produced no output."
                        : stderr);
            }

            T? parsed;
            try
            {
                parsed = JsonSerializer.Deserialize<T>(stdout, JsonOptions);
            }
            catch (JsonException)
            {
                var detail = string.IsNullOrWhiteSpace(stderr) ? string.Empty : $" {stderr}";
                throw new InvalidOperationException($"RokuKit CLI returned malformed JSON (exit code {process.ExitCode}).{detail}");
            }
            if (parsed is null)
            {
                throw new InvalidOperationException("Failed to deserialize RokuKit CLI JSON output.");
            }
            return parsed;
        }
        finally
        {
            _running.TryRemove(process.Id, out _);
            TryKillTree(process);
        }
    }
}
