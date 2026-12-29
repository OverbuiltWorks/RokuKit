using RokuKit.Core;
using Xunit;

namespace RokuKit.Tests;

public sealed class RuntimeCliBridgeTests
{
    [Fact]
    public async Task CertCheckAndUnitTestsAndSimRunPassOnSampleChannel()
    {
        var sampleDir = RuntimeCliBridge.ResolveDefaultSampleChannel();
        Assert.NotNull(sampleDir);

        var bridge = new RuntimeCliBridge();
        Assert.True(File.Exists(bridge.CliScriptPath), $"Missing CLI at {bridge.CliScriptPath}");

        var check = await bridge.CertCheckAsync(sampleDir!);
        Assert.True(check.Ok);
        Assert.Equal(0, check.Summary.Errors);
        Assert.True(check.Summary.Passed >= 15);

        var tests = await bridge.RunTestsAsync(sampleDir!);
        Assert.True(tests.Ok);
        Assert.Equal(4, tests.Summary.Total);
        Assert.Equal(4, tests.Summary.Passed);

        var simOutDir = Path.Combine(Path.GetTempPath(), $"rokukit-dotnet-sim-{Guid.NewGuid():N}");
        try
        {
            var sim = await bridge.RunSimulationAsync(sampleDir!, ["Down", "Select"], simOutDir, 1280, 720);
            Assert.True(sim.Ok);
            Assert.Single(sim.Screenshots);
            Assert.True(File.Exists(sim.Screenshots[0]));
            Assert.Equal("detail", sim.FinalState.ActiveView);
        }
        finally
        {
            if (Directory.Exists(simOutDir))
            {
                Directory.Delete(simOutDir, recursive: true);
            }
        }
    }

    [Fact]
    public async Task ContactSheetAndPartyTestGiveTheStudioPagesToShow()
    {
        var hello = RuntimeCliBridge.ResolveDefaultSampleChannel();
        Assert.NotNull(hello);
        Assert.Null(RuntimeCliBridge.FindPartyScript(hello!));
        var party = Path.Combine(Path.GetDirectoryName(hello!)!, "party-channel");
        var script = RuntimeCliBridge.FindPartyScript(party);
        Assert.NotNull(script);

        var outDir = Path.Combine(Path.GetTempPath(), $"rokukit-dotnet-sheet-{Guid.NewGuid():N}");
        try
        {
            var bridge = new RuntimeCliBridge();
            var sheet = await bridge.RunSimulationAsync(hello!, ["Down", "Select", "Options"], outDir, 1920, 1080, contactSheet: true);
            Assert.True(sheet.Ok, sheet.Error);
            Assert.Equal("live", sheet.Engine);
            Assert.Equal(4, sheet.Screenshots.Count);
            Assert.Single(sheet.ContactSheets);
            Assert.True(File.Exists(sheet.ContactSheets[0]));
            Assert.Empty(sheet.Problems);

            var run = await bridge.RunPartyTestAsync(party, script!, Path.Combine(outDir, "party"));
            Assert.True(run.Ok, run.Error);
            Assert.All(run.Steps, s => Assert.True(s.Ok, s.Detail));
            Assert.Single(run.Sheets);
            Assert.True(File.Exists(run.Sheets[0]));
        }
        finally
        {
            if (Directory.Exists(outDir))
            {
                Directory.Delete(outDir, recursive: true);
            }
        }
    }

    [Fact]
    public async Task DeviceBridgeRefusesMetadataHostBeforeSpawningProcess()
    {
        var bridge = new RuntimeCliBridge();
        var info = await bridge.GetDeviceInfoAsync("169.254.169.254", 8060);
        Assert.False(info.Ok);
        Assert.Contains("metadata", info.Error ?? string.Empty, StringComparison.OrdinalIgnoreCase);
    }
}
