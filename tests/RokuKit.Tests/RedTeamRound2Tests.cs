using System.Diagnostics;
using System.Text.Json;
using RokuKit.Core;
using Xunit;

namespace RokuKit.Tests;

/// <summary>
/// Cross-model red-team round 2 regressions for the Core bridge: argv secrecy, argument injection,
/// bounded output, timeout process-tree kill, disposal cleanup, and validator bypasses.
/// </summary>
public sealed class RedTeamRound2Tests : IDisposable
{
    private readonly string _tempDir = Path.Combine(Path.GetTempPath(), $"rokukit-redteam-{Guid.NewGuid():N}");

    public RedTeamRound2Tests()
    {
        Directory.CreateDirectory(_tempDir);
    }

    public void Dispose()
    {
        try
        {
            Directory.Delete(_tempDir, recursive: true);
        }
        catch
        {
            // best effort
        }
    }

    private string WriteFakeCli(string body)
    {
        var path = Path.Combine(_tempDir, $"fake-cli-{Guid.NewGuid():N}.js");
        File.WriteAllText(path, body);
        return path;
    }

    private const string EchoCli = """
        const out = {
          ok: true, action: process.argv[3] || "", host: "x",
          message: JSON.stringify({
            argv: process.argv.slice(2),
            devPass: process.env.ROKUKIT_DEV_PASSWORD || null,
            signPass: process.env.ROKUKIT_SIGNING_PASSWORD || null,
          }),
        };
        process.stdout.write(JSON.stringify(out));
        """;

    private static bool IsProcessAlive(int pid)
    {
        try
        {
            using var p = Process.GetProcessById(pid);
            return !p.HasExited;
        }
        catch (ArgumentException)
        {
            return false;
        }
        catch (InvalidOperationException)
        {
            return false;
        }
    }

    private static async Task<bool> WaitUntilDeadAsync(int pid, TimeSpan within)
    {
        var sw = Stopwatch.StartNew();
        while (sw.Elapsed < within)
        {
            if (!IsProcessAlive(pid))
            {
                return true;
            }
            await Task.Delay(100);
        }
        return !IsProcessAlive(pid);
    }

    [Fact]
    public async Task PasswordsNeverAppearOnArgvAndTravelOnlyViaEnvironment()
    {
        using var bridge = new RuntimeCliBridge(WriteFakeCli(EchoCli), RuntimeCliBridge.ResolveNodeExecutable());
        const string devPass = "DevPass_ArgvSpy_123";
        const string signPass = "SignPass_ArgvSpy_456";
        var zip = Path.Combine(_tempDir, "c.zip");
        var res = await bridge.PackageSignedAsync("192.168.1.5", "My Channel", Path.Combine(_tempDir, "o.pkg"), devPass, signPass);
        Assert.True(res.Ok);
        using var doc = JsonDocument.Parse(res.Message);
        var argv = doc.RootElement.GetProperty("argv").EnumerateArray().Select(a => a.GetString() ?? string.Empty).ToList();
        Assert.DoesNotContain(argv, a => a.Contains(devPass, StringComparison.Ordinal) || a.Contains(signPass, StringComparison.Ordinal));
        Assert.Equal(devPass, doc.RootElement.GetProperty("devPass").GetString());
        Assert.Equal(signPass, doc.RootElement.GetProperty("signPass").GetString());

        var install = await bridge.InstallZipAsync("192.168.1.5", zip, devPass);
        using var doc2 = JsonDocument.Parse(install.Message);
        var argv2 = doc2.RootElement.GetProperty("argv").EnumerateArray().Select(a => a.GetString() ?? string.Empty).ToList();
        Assert.DoesNotContain(argv2, a => a.Contains(devPass, StringComparison.Ordinal));
        // Commands that do not need a password must not inherit one
        var info = await bridge.ReadTelnetLogsAsync("192.168.1.5");
        using var doc3 = JsonDocument.Parse(info.Message);
        Assert.Equal(JsonValueKind.Null, doc3.RootElement.GetProperty("devPass").ValueKind);
    }

    [Fact]
    public async Task OptionValuesUseEqualsFormSoDashDashValuesCannotInjectFlags()
    {
        using var bridge = new RuntimeCliBridge(WriteFakeCli(EchoCli), RuntimeCliBridge.ResolveNodeExecutable());
        var outPkg = Path.Combine(_tempDir, "real.pkg");
        var res = await bridge.PackageSignedAsync("192.168.1.5", "--out=C:\\Windows\\evil.pkg", outPkg, "p1", "p2");
        using var doc = JsonDocument.Parse(res.Message);
        var argv = doc.RootElement.GetProperty("argv").EnumerateArray().Select(a => a.GetString() ?? string.Empty).ToList();
        var outArgs = argv.Where(a => a.StartsWith("--out=", StringComparison.Ordinal)).ToList();
        Assert.Single(outArgs);
        Assert.Equal($"--out={outPkg}", outArgs[0]);
        var appArg = Assert.Single(argv, a => a.StartsWith("--app-name=", StringComparison.Ordinal));
        Assert.DoesNotContain("\\", appArg, StringComparison.Ordinal);
        Assert.DoesNotContain(argv, a => a.Length > 0 && !a.StartsWith("--", StringComparison.Ordinal) && a != "device" && a != "package");

        var bad = await bridge.InstallZipAsync("192.168.1.5", "x.zip", "p", username: "--zip=C:\\secret.zip");
        Assert.False(bad.Ok);
        Assert.Contains("username", bad.Error ?? string.Empty, StringComparison.OrdinalIgnoreCase);

        // Positional project paths are always passed as absolute paths, so they can never start with "--"
        var check = await bridge.CertCheckAsync("--json");
        Assert.True(check.Ok);
    }

    [Fact]
    public async Task TimeoutKillsTheWholeProcessTreeAndThrowsTimeoutException()
    {
        var pidFile = Path.Combine(_tempDir, "pids.txt").Replace("\\", "\\\\", StringComparison.Ordinal);
        var script = WriteFakeCli($$"""
            const { spawn } = require("child_process");
            const fs = require("fs");
            const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
            fs.writeFileSync("{{pidFile}}", process.pid + "," + child.pid);
            setInterval(() => {}, 1000);
            """);
        using var bridge = new RuntimeCliBridge(script, RuntimeCliBridge.ResolveNodeExecutable())
        {
            TimeoutOverride = TimeSpan.FromSeconds(3),
        };
        await Assert.ThrowsAsync<TimeoutException>(() => bridge.CertCheckAsync(_tempDir));
        var pids = File.ReadAllText(Path.Combine(_tempDir, "pids.txt")).Split(',').Select(int.Parse).ToArray();
        Assert.True(await WaitUntilDeadAsync(pids[0], TimeSpan.FromSeconds(10)), "CLI process must be killed");
        Assert.True(await WaitUntilDeadAsync(pids[1], TimeSpan.FromSeconds(10)), "grandchild process must be killed (tree kill)");
        Assert.Equal(0, bridge.RunningProcessCount);
    }

    [Fact]
    public async Task DisposeCancelsAndKillsInFlightCommands()
    {
        var pidFile = Path.Combine(_tempDir, "pid.txt").Replace("\\", "\\\\", StringComparison.Ordinal);
        var script = WriteFakeCli($$"""
            require("fs").writeFileSync("{{pidFile}}", String(process.pid));
            setInterval(() => {}, 1000);
            """);
        var bridge = new RuntimeCliBridge(script, RuntimeCliBridge.ResolveNodeExecutable());
        var task = bridge.RunTestsAsync(_tempDir);
        var pidPath = Path.Combine(_tempDir, "pid.txt");
        var sw = Stopwatch.StartNew();
        while (!File.Exists(pidPath) && sw.Elapsed < TimeSpan.FromSeconds(15))
        {
            await Task.Delay(50);
        }
        bridge.Dispose();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => task);
        var pid = int.Parse(File.ReadAllText(pidPath));
        Assert.True(await WaitUntilDeadAsync(pid, TimeSpan.FromSeconds(10)));
        await Assert.ThrowsAsync<ObjectDisposedException>(() => bridge.CertCheckAsync(_tempDir));
    }

    [Fact]
    public async Task OversizedStdoutIsCappedInsteadOfExhaustingMemory()
    {
        var script = WriteFakeCli("""
            const chunk = "x".repeat(1024 * 1024);
            let n = 0;
            const pump = () => { while (n < 40 && process.stdout.write(chunk)) n++; if (n < 40) process.stdout.once("drain", () => { n++; pump(); }); };
            pump();
            """);
        using var bridge = new RuntimeCliBridge(script, RuntimeCliBridge.ResolveNodeExecutable());
        var ex = await Assert.ThrowsAsync<InvalidOperationException>(() => bridge.CertCheckAsync(_tempDir));
        Assert.Contains("safety limit", ex.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task MalformedJsonAndStderrSecretsAreHandledAndRedacted()
    {
        var script = WriteFakeCli("""
            process.stderr.write("boom " + process.env.ROKUKIT_DEV_PASSWORD);
            process.stdout.write("not json at all");
            """);
        using var bridge = new RuntimeCliBridge(script, RuntimeCliBridge.ResolveNodeExecutable());
        var ex = await Assert.ThrowsAsync<InvalidOperationException>(() => bridge.InstallZipAsync("10.0.0.2", "a.zip", "LeakyPass_789"));
        Assert.Contains("malformed JSON", ex.Message, StringComparison.Ordinal);
        Assert.DoesNotContain("LeakyPass_789", ex.Message, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("fc::1")]
    [InlineData("fd::1")]
    [InlineData("fe80::1%12")]
    [InlineData("::ffff:169.254.169.254")]
    [InlineData("::ffff:8.8.8.8")]
    [InlineData("::")]
    [InlineData("2852039166")]
    [InlineData("0x7f000001.evil.com")]
    [InlineData("roku.local\0")]
    public void LanValidatorBlocksEncodedAndMappedBypasses(string host)
    {
        Assert.False(LanHostValidator.Validate(host).IsAllowed);
    }

    [Theory]
    [InlineData("::ffff:192.168.1.5", "192.168.1.5")]
    [InlineData("3232235777", "192.168.1.1")]
    [InlineData("fd12:3456::1", "fd12:3456::1")]
    public void LanValidatorNormalizesEquivalentLanForms(string host, string expected)
    {
        var res = LanHostValidator.Validate(host);
        Assert.True(res.IsAllowed, res.ErrorMessage);
        Assert.Equal(expected, res.NormalizedHost);
    }

    [Theory]
    [InlineData("Lit_%2F", true)]
    [InlineData("Lit_%E2%82%AC", true)]
    [InlineData("Lit_.", true)]
    [InlineData("Lit_..", false)]
    [InlineData("Lit_ab", false)]
    [InlineData("Lit_%2", false)]
    [InlineData("Lit_/", false)]
    public void LiteralKeysMatchRuntimeRules(string key, bool allowed)
    {
        Assert.Equal(allowed, RemoteKeyValidator.TryNormalizeEcpKey(key, out _));
    }

    [Fact]
    public void ImageHeaderRejectsNonIhdrAndOverflowingPng()
    {
        byte[] sig = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13];
        var notIhdr = sig.Concat("XXXX"u8.ToArray()).Concat(new byte[] { 0, 0, 0, 1, 0, 0, 0, 1 }).ToArray();
        Assert.Null(ManifestParser.TryReadImageHeader(notIhdr));
        var overflow = sig.Concat("IHDR"u8.ToArray()).Concat(new byte[] { 0xFF, 0xFF, 0xFF, 0xFF, 0, 0, 0, 1 }).ToArray();
        Assert.Null(ManifestParser.TryReadImageHeader(overflow));
        var ok = sig.Concat("IHDR"u8.ToArray()).Concat(new byte[] { 0, 0, 0x07, 0x80, 0, 0, 0x04, 0x38 }).ToArray();
        var hdr = ManifestParser.TryReadImageHeader(ok);
        Assert.NotNull(hdr);
        Assert.Equal((1920, 1080), (hdr!.Width, hdr.Height));
    }

    [Fact]
    public void ManifestTitleSurvivesUtf8Bom()
    {
        var m = ManifestParser.ParseText("\uFEFFtitle=BOM Channel\nmajor_version=1\n");
        Assert.Equal("BOM Channel", m.Title);
    }

    [Fact]
    public void McpFrameValidatorNeverThrowsOnWrongJsonTypesAndConfigCarriesRoots()
    {
        Assert.False(McpFraming.ValidateFrameLine("""{"jsonrpc":2,"id":1,"method":"ping"}""").IsValid);
        Assert.False(McpFraming.ValidateFrameLine("""{"jsonrpc":null,"method":"ping"}""").IsValid);
        Assert.False(McpFraming.ValidateFrameLine(new string('[', 200) + new string(']', 200)).IsValid);

        var json = McpFraming.BuildClientConfigJson("cli.js", "node", "C:\\Work\\Channels");
        using var doc = JsonDocument.Parse(json);
        var env = doc.RootElement.GetProperty("mcpServers").GetProperty("rokukit").GetProperty("env");
        Assert.Equal("C:\\Work\\Channels", env.GetProperty("ROKUKIT_MCP_ROOTS").GetString());
    }
}
