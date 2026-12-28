using System.Diagnostics;
using System.Text.Json;

namespace RokuKit.Core;

public sealed class RuntimeCliBridge
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
    };

    public string NodeExecutable { get; }
    public string CliScriptPath { get; }

    public RuntimeCliBridge(string? cliScriptPath = null, string? nodeExecutable = null)
    {
        CliScriptPath = !string.IsNullOrWhiteSpace(cliScriptPath)
            ? Path.GetFullPath(cliScriptPath)
            : ResolveCliScriptPath();
        NodeExecutable = !string.IsNullOrWhiteSpace(nodeExecutable)
            ? nodeExecutable
            : ResolveNodeExecutable();
    }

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

    public static string ResolveNodeExecutable()
    {
        var programFilesNode = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
            "nodejs",
            "node.exe");
        if (File.Exists(programFilesNode))
        {
            return programFilesNode;
        }
        return "node";
    }

    public Task<BuildResultDto> BuildChannelAsync(string projectDir, string? outZip = null, CancellationToken ct = default)
    {
        var args = new List<string> { "build", projectDir, "--json" };
        if (!string.IsNullOrWhiteSpace(outZip))
        {
            args.Add("--out");
            args.Add(outZip);
        }
        return RunJsonAsync<BuildResultDto>(args, null, TimeSpan.FromSeconds(45), ct);
    }

    public Task<CheckResultDto> CertCheckAsync(string projectDir, CancellationToken ct = default)
    {
        return RunJsonAsync<CheckResultDto>(["check", projectDir, "--json"], null, TimeSpan.FromSeconds(45), ct);
    }

    public Task<TestRunResultDto> RunTestsAsync(string projectDir, CancellationToken ct = default)
    {
        return RunJsonAsync<TestRunResultDto>(["test", projectDir, "--json"], null, TimeSpan.FromSeconds(45), ct);
    }

    public async Task<SimRunResultDto> RunSimulationAsync(
        string projectDir,
        IReadOnlyList<string> keySequence,
        string outDir,
        int width = 1280,
        int height = 720,
        CancellationToken ct = default)
    {
        var steps = new List<Dictionary<string, object>>();
        foreach (var rawKey in keySequence)
        {
            if (RemoteKeyValidator.TryNormalizeSimulatorAction(rawKey, out var action))
            {
                steps.Add(new Dictionary<string, object> { ["action"] = action });
            }
        }
        steps.Add(new Dictionary<string, object>
        {
            ["action"] = "screenshot",
            ["name"] = "live-frame.png",
        });

        Directory.CreateDirectory(outDir);
        var tempScript = Path.Combine(Path.GetTempPath(), $"rokukit-sim-{Guid.NewGuid():N}.json");
        try
        {
            await File.WriteAllTextAsync(tempScript, JsonSerializer.Serialize(steps), ct);
            var args = new List<string>
            {
                "run",
                projectDir,
                "--script",
                tempScript,
                "--out-dir",
                outDir,
                "--width",
                width.ToString(),
                "--height",
                height.ToString(),
                "--json",
            };
            return await RunJsonAsync<SimRunResultDto>(args, null, TimeSpan.FromSeconds(45), ct);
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

    public Task<DiscoverResultDto> DiscoverDevicesAsync(int timeoutMs = 2000, CancellationToken ct = default)
    {
        return RunJsonAsync<DiscoverResultDto>(
            ["device", "discover", "--timeout", timeoutMs.ToString(), "--json"],
            null,
            TimeSpan.FromSeconds(15),
            ct);
    }

    public Task<DeviceInfoDto> GetDeviceInfoAsync(string host, int port = 8060, CancellationToken ct = default)
    {
        var validation = LanHostValidator.Validate(host);
        if (!validation.IsAllowed)
        {
            return Task.FromResult(new DeviceInfoDto { Ok = false, Host = host, Port = port, Error = validation.ErrorMessage });
        }
        return RunJsonAsync<DeviceInfoDto>(
            ["device", "info", "--host", validation.NormalizedHost, "--port", port.ToString(), "--json"],
            null,
            TimeSpan.FromSeconds(15),
            ct);
    }

    public Task<DeviceActionDto> SendDeviceKeypressAsync(string host, string key, int port = 8060, CancellationToken ct = default)
    {
        var validation = LanHostValidator.Validate(host);
        if (!validation.IsAllowed)
        {
            return Task.FromResult(new DeviceActionDto { Ok = false, Action = "keypress", Host = host, Error = validation.ErrorMessage });
        }
        if (!RemoteKeyValidator.TryNormalizeEcpKey(key, out var safeKey))
        {
            return Task.FromResult(new DeviceActionDto { Ok = false, Action = "keypress", Host = host, Error = $"Unsupported remote key: {key}" });
        }
        return RunJsonAsync<DeviceActionDto>(
            ["device", "keypress", "--host", validation.NormalizedHost, "--port", port.ToString(), "--key", safeKey, "--json"],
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
        if (!validation.IsAllowed)
        {
            return Task.FromResult(new DeviceActionDto { Ok = false, Action = "install", Host = host, Error = validation.ErrorMessage });
        }
        var env = new Dictionary<string, string> { ["ROKUKIT_DEV_PASSWORD"] = devPassword };
        return RunJsonAsync<DeviceActionDto>(
            ["device", "install", "--host", validation.NormalizedHost, "--port", port.ToString(), "--user", username, "--zip", zipPath, "--json"],
            env,
            TimeSpan.FromSeconds(35),
            ct);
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
        if (!validation.IsAllowed)
        {
            return Task.FromResult(new DeviceActionDto { Ok = false, Action = "screenshot", Host = host, Error = validation.ErrorMessage });
        }
        var env = new Dictionary<string, string> { ["ROKUKIT_DEV_PASSWORD"] = devPassword };
        return RunJsonAsync<DeviceActionDto>(
            ["device", "screenshot", "--host", validation.NormalizedHost, "--port", port.ToString(), "--user", username, "--out", outPath, "--json"],
            env,
            TimeSpan.FromSeconds(25),
            ct);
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
        if (!validation.IsAllowed)
        {
            return Task.FromResult(new DeviceActionDto { Ok = false, Action = "package", Host = host, Error = validation.ErrorMessage });
        }
        var env = new Dictionary<string, string>
        {
            ["ROKUKIT_DEV_PASSWORD"] = devPassword,
            ["ROKUKIT_SIGNING_PASSWORD"] = signingPassword,
        };
        return RunJsonAsync<DeviceActionDto>(
            ["device", "package", "--host", validation.NormalizedHost, "--port", port.ToString(), "--user", username, "--app-name", appName, "--out", outPath, "--json"],
            env,
            TimeSpan.FromSeconds(35),
            ct);
    }

    public Task<DeviceActionDto> ReadTelnetLogsAsync(
        string host,
        int port = 8085,
        int durationMs = 2500,
        int maxLines = 150,
        CancellationToken ct = default)
    {
        var validation = LanHostValidator.Validate(host);
        if (!validation.IsAllowed)
        {
            return Task.FromResult(new DeviceActionDto { Ok = false, Action = "logs", Host = host, Error = validation.ErrorMessage });
        }
        return RunJsonAsync<DeviceActionDto>(
            [
                "device", "logs",
                "--host", validation.NormalizedHost,
                "--port", port.ToString(),
                "--duration", durationMs.ToString(),
                "--max-lines", maxLines.ToString(),
                "--json",
            ],
            null,
            TimeSpan.FromSeconds(20),
            ct);
    }

    private async Task<T> RunJsonAsync<T>(
        IReadOnlyList<string> cliArgs,
        IReadOnlyDictionary<string, string>? extraEnv,
        TimeSpan timeout,
        CancellationToken ct)
    {
        if (!File.Exists(CliScriptPath))
        {
            throw new FileNotFoundException($"RokuKit runtime CLI not found at {CliScriptPath}. Build runtime/ first.", CliScriptPath);
        }

        var psi = new ProcessStartInfo
        {
            FileName = NodeExecutable,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            RedirectStandardInput = false,
            CreateNoWindow = true,
        };
        psi.ArgumentList.Add(CliScriptPath);
        foreach (var arg in cliArgs)
        {
            psi.ArgumentList.Add(arg);
        }
        if (extraEnv is not null)
        {
            foreach (var kv in extraEnv)
            {
                psi.Environment[kv.Key] = kv.Value;
            }
        }

        using var process = new Process { StartInfo = psi };
        process.Start();

        using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        linkedCts.CancelAfter(timeout);

        var stdoutTask = process.StandardOutput.ReadToEndAsync(linkedCts.Token);
        var stderrTask = process.StandardError.ReadToEndAsync(linkedCts.Token);

        try
        {
            await process.WaitForExitAsync(linkedCts.Token);
        }
        catch (OperationCanceledException)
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
                // ignore kill race
            }
            throw;
        }

        var stdout = (await stdoutTask).Trim();
        var stderr = (await stderrTask).Trim();

        if (string.IsNullOrWhiteSpace(stdout))
        {
            throw new InvalidOperationException(
                string.IsNullOrWhiteSpace(stderr)
                    ? $"RokuKit CLI exited with code {process.ExitCode} and produced no output."
                    : stderr);
        }

        var parsed = JsonSerializer.Deserialize<T>(stdout, JsonOptions);
        if (parsed is null)
        {
            throw new InvalidOperationException("Failed to deserialize RokuKit CLI JSON output.");
        }
        return parsed;
    }
}
