using System.Diagnostics;
using System.Text.Json;
using RokuKit.Core;
using Xunit;

namespace RokuKit.Tests;

/// <summary>
/// Red-Team Round 3 regressions: Windows Job Object x64 struct alignment & assignment, portable zip layout
/// resolution, clear human error when node is missing, --name=value escaping with spaces/quotes/backslashes,
/// stale password env scrubbing, MCP roots combination, and JPEG parser hardening.
/// </summary>
public sealed class RedTeamRound3Tests : IDisposable
{
    private readonly string _tempDir = Path.Combine(Path.GetTempPath(), $"rokukit-r3-{Guid.NewGuid():N}");

    public RedTeamRound3Tests()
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

    [Fact]
    public void WindowsJobObjectHasExpectedStructSizeAndAssignsChildProcess()
    {
        if (!OperatingSystem.IsWindows())
        {
            return;
        }

        // Win32 JOBOBJECT_EXTENDED_LIMIT_INFORMATION is 144 bytes on x64 and 112 bytes on x86.
        var expectedSize = Environment.Is64BitProcess ? 144 : 112;
        Assert.Equal(expectedSize, WindowsJobObject.ExtendedLimitInfoStructSize);
        Assert.True(WindowsJobObject.IsJobHandleCreated, "Kill-on-close Job Object handle must initialize on Windows.");

        var node = RuntimeCliBridge.ResolveNodeExecutable();
        var psi = new ProcessStartInfo
        {
            FileName = node,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
        };
        psi.ArgumentList.Add("-e");
        psi.ArgumentList.Add("setTimeout(() => {}, 5000)");
        using var proc = Process.Start(psi)!;
        try
        {
            Assert.True(WindowsJobObject.TryAssign(proc), "AssignProcessToJobObject should succeed for a live child process.");
        }
        finally
        {
            try
            {
                if (!proc.HasExited)
                {
                    proc.Kill(entireProcessTree: true);
                }
            }
            catch
            {
                // ignore
            }
        }
    }

    [Fact]
    public void PortableZipLayoutResolvesCliAndSampleRelativeToAppDirectoryFirst()
    {
        var portableAppDir = Path.Combine(_tempDir, "Portable RokuKit v0.1.0");
        var cliDir = Path.Combine(portableAppDir, "runtime", "dist");
        var sampleDir = Path.Combine(portableAppDir, "samples", "hello-channel");
        Directory.CreateDirectory(cliDir);
        Directory.CreateDirectory(sampleDir);

        var expectedCli = Path.Combine(cliDir, "cli.js");
        File.WriteAllText(expectedCli, "// portable cli");
        File.WriteAllText(Path.Combine(sampleDir, "manifest"), "title=Portable Sample\n");

        var resolvedCli = RuntimeCliBridge.ResolveCliScriptPath(portableAppDir);
        var resolvedSample = RuntimeCliBridge.ResolveDefaultSampleChannel(portableAppDir);

        Assert.Equal(Path.GetFullPath(expectedCli), Path.GetFullPath(resolvedCli));
        Assert.Equal(Path.GetFullPath(sampleDir), Path.GetFullPath(resolvedSample!));
    }

    [Fact]
    public async Task MissingNodeExecutableThrowsClearHumanMessage()
    {
        var dummyCli = Path.Combine(_tempDir, "dummy-cli.js");
        File.WriteAllText(dummyCli, "console.log('{}');");
        var bogusNode = Path.Combine(_tempDir, "nonexistent-dir", "node-missing.exe");
        using var bridge = new RuntimeCliBridge(dummyCli, bogusNode);

        Assert.False(RuntimeCliBridge.IsNodeAvailable(bogusNode));
        var ex = await Assert.ThrowsAsync<InvalidOperationException>(() => bridge.CertCheckAsync(_tempDir));
        Assert.Contains("Node.js", ex.Message, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("PATH", ex.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task ArgumentListEscapesSpacesQuotesBackslashesAndScrubsStaleParentPasswords()
    {
        var echoCli = Path.Combine(_tempDir, "echo-r3.js");
        File.WriteAllText(echoCli, """
            process.stdout.write(JSON.stringify({
              ok: true,
              action: "echo",
              host: "127.0.0.1",
              message: JSON.stringify({
                argv: process.argv.slice(2),
                devPass: process.env.ROKUKIT_DEV_PASSWORD ?? null,
                signPass: process.env.ROKUKIT_SIGNING_PASSWORD ?? null,
              }),
            }));
            """);

        // Verify stale parent ROKUKIT_*_PASSWORD values are scrubbed from child environment
        var prevDev = Environment.GetEnvironmentVariable("ROKUKIT_DEV_PASSWORD");
        var prevSign = Environment.GetEnvironmentVariable("ROKUKIT_SIGNING_PASSWORD");
        Environment.SetEnvironmentVariable("ROKUKIT_DEV_PASSWORD", "STALE_PARENT_DEV_SECRET");
        Environment.SetEnvironmentVariable("ROKUKIT_SIGNING_PASSWORD", "STALE_PARENT_SIGN_SECRET");
        try
        {
            using var bridge = new RuntimeCliBridge(echoCli, RuntimeCliBridge.ResolveNodeExecutable());
            var trickyValue = """C:\My Projects\Roku "Test"\a=b\""";
            var res = await bridge.RunRawJsonAsync<DeviceActionDto>(
                ["device", "info", RuntimeCliBridge.Opt("custom", trickyValue), "--json"],
                null,
                TimeSpan.FromSeconds(15));
            Assert.True(res.Ok);
            using var doc = JsonDocument.Parse(res.Message);
            var argv = doc.RootElement.GetProperty("argv").EnumerateArray().Select(e => e.GetString()).ToList();
            Assert.Contains($"--custom={trickyValue}", argv);
            Assert.Equal(JsonValueKind.Null, doc.RootElement.GetProperty("devPass").ValueKind);
            Assert.Equal(JsonValueKind.Null, doc.RootElement.GetProperty("signPass").ValueKind);
        }
        finally
        {
            Environment.SetEnvironmentVariable("ROKUKIT_DEV_PASSWORD", prevDev);
            Environment.SetEnvironmentVariable("ROKUKIT_SIGNING_PASSWORD", prevSign);
        }
    }

    [Fact]
    public void CombineAllowedRootsDeduplicatesSubdirsAndPreservesSiblingFolders()
    {
        var rootA = Path.Combine(_tempDir, "root");
        var childA = Path.Combine(rootA, "samples", "hello-channel");
        var siblingA = Path.Combine(_tempDir, "root-sibling");
        Directory.CreateDirectory(childA);
        Directory.CreateDirectory(siblingA);

        var combined = McpFraming.CombineAllowedRoots(rootA + Path.DirectorySeparatorChar, childA, siblingA);
        var parts = combined.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries);
        Assert.Equal(2, parts.Length);
        Assert.Equal(Path.GetFullPath(rootA), parts[0]);
        Assert.Equal(Path.GetFullPath(siblingA), parts[1]);
    }

    [Fact]
    public void JpegHeaderParserStopsAtScanDataAndRejectsZeroDimensions()
    {
        // JPEG where a fake SOF0 appears AFTER Start-of-Scan (0xFF 0xDA) must be rejected
        byte[] fakeAfterSos =
        [
            0xFF, 0xD8,
            0xFF, 0xDA, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3F, 0x00,
            0xFF, 0xC0, 0x00, 0x11, 0x08, 0x04, 0x38, 0x07, 0x80, 0x03, 0x01, 0x22, 0x00,
        ];
        Assert.Null(ManifestParser.TryReadImageHeader(fakeAfterSos));

        // JPEG with 0x0 dimensions must be rejected
        byte[] zeroDims =
        [
            0xFF, 0xD8,
            0xFF, 0xC0, 0x00, 0x11, 0x08, 0x00, 0x00, 0x00, 0x00, 0x03, 0x01, 0x22, 0x00,
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xFF, 0xD9, 0x00,
        ];
        Assert.Null(ManifestParser.TryReadImageHeader(zeroDims));

        // Valid minimal JPEG with exact-length SOF0 (1280x720)
        byte[] validJpeg =
        [
            0xFF, 0xD8,
            0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
            0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x02, 0xD0, 0x05, 0x00,
        ];
        var hdr = ManifestParser.TryReadImageHeader(validJpeg);
        Assert.NotNull(hdr);
        Assert.Equal(("jpeg", 1280, 720), (hdr!.Format, hdr.Width, hdr.Height));
    }
}
