using System.Net;
using System.Net.Sockets;
using System.Runtime.Versioning;
using System.Text;
using System.Text.Json;
using RokuKit.Core;
using Xunit;

namespace RokuKit.Tests;

/// <summary>What the Studio keeps running: the simulated channel, the debug console, the remote, reload on save and saved settings.</summary>
public sealed class LiveStudioTests : IDisposable
{
    private readonly string _dir = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), $"rokukit-studio-{Guid.NewGuid():N}")).FullName;

    public void Dispose()
    {
        try
        {
            Directory.Delete(_dir, recursive: true);
        }
        catch (IOException)
        {
            // best effort
        }
    }

    private static async Task Until(Func<bool> ok, string what)
    {
        for (var end = DateTime.UtcNow.AddSeconds(10); !ok(); await Task.Delay(10))
        {
            Assert.True(DateTime.UtcNow < end, $"In time: {what}");
        }
    }

    // ---- simulator

    [Fact]
    public async Task OneWorkerAnswersEveryKeyAndSendsOnlyWhatChanged()
    {
        var bridge = new RuntimeCliBridge();
        using var sim = new SimServeClient(bridge.CliScriptPath, bridge.NodeExecutable);
        var frames = new List<SimFrameUpdate>();
        var ended = new List<SimEnded>();
        sim.FrameReceived += f => { lock (frames) frames.Add(f); };
        sim.Ended += e => { lock (ended) ended.Add(e); };
        var hello = RuntimeCliBridge.ResolveDefaultSampleChannel()!;

        var started = await sim.StartAsync(hello, 1920, 1080);
        Assert.True(started.Ok, started.Error);
        Assert.Equal(("scenegraph", "MainScene", 1920, 1080), (started.Engine, started.Scene, started.DesignWidth, started.DesignHeight));
        Assert.True(frames[0].IsFullFrame);
        Assert.Equal(1920 * 1080 * 4, frames[0].Pixels.Length);
        var worker = sim.WorkerProcessId;
        Assert.NotNull(worker);

        var count = frames.Count;
        var key = await sim.KeyAsync("down");
        Assert.True(key.Ok, key.Error);
        Assert.True(frames.Count > count, "The picture comes before the answer.");
        Assert.False(frames[count].IsFullFrame);
        Assert.True(frames[count].Pixels.Length < 1920 * 1080 * 2, "A moved focus is a small part of the screen.");
        // The accent colour #E86F3A of the focused card, as BGRA
        Assert.Contains(frames[count].Pixels.Chunk(4), p => p is [0x3A, 0x6F, 0xE8, 0xFF]);

        var tree = (await sim.TreeAsync()).Tree;
        Assert.NotNull(tree);
        Assert.Equal(("MainScene", true), (tree.Type, tree.Focused));
        var status = Assert.Single(tree.Children, c => c.Id == "statusLabel");
        Assert.Equal("Focused: SceneGraph Grid Tour", status.Text);
        Assert.Equal((1024d, 38d), (status.Bounds!.Value.X, status.Bounds.Value.Y));
        Assert.False(Assert.Single(tree.Children, c => c.Id == "player").Visible);

        Assert.True((await sim.KeyAsync("back")).Ok);
        await Until(() => { lock (ended) return ended.Count == 1; }, "the channel closes");
        Assert.Null(ended[0].Error);
        Assert.False((await sim.KeyAsync("up")).Ok);

        var again = await sim.StartAsync(hello, 1280, 720, ("demo-003", "episode"), [new SimAction("back"), SimAction.DeepLink("demo-002", "movie")]);
        Assert.True(again.Ok, again.Error);
        Assert.Equal((1280, 720), (frames[^1].Width, frames[^1].Height));
        Assert.Equal("Deep Link: SceneGraph Grid Tour", (await sim.TreeAsync()).Tree!.Children.Single(c => c.Id == "statusLabel").Text);
        Assert.Equal(worker, sim.WorkerProcessId);
    }

    [Fact]
    public async Task AKilledWorkerFailsLoudlyAndTheNextStartGetsANewOne()
    {
        var bridge = new RuntimeCliBridge();
        using var sim = new SimServeClient(bridge.CliScriptPath, bridge.NodeExecutable);
        var ended = new TaskCompletionSource<SimEnded>();
        sim.Ended += e => ended.TrySetResult(e);
        var hello = RuntimeCliBridge.ResolveDefaultSampleChannel()!;
        Assert.True((await sim.StartAsync(hello, 1280, 720)).Ok);
        var first = sim.WorkerProcessId!.Value;
        using (var p = System.Diagnostics.Process.GetProcessById(first))
        {
            p.Kill(entireProcessTree: true);
            await p.WaitForExitAsync();
        }
        Assert.NotNull((await ended.Task.WaitAsync(TimeSpan.FromSeconds(10))).Error);
        Assert.True((await sim.StartAsync(hello, 1280, 720)).Ok);
        Assert.NotEqual(first, sim.WorkerProcessId);
    }

    [Theory]
    [InlineData("""{"width":10,"height":10,"rects":[[8,0,4,1]],"data":""}""")]
    [InlineData("""{"width":10,"height":10,"rects":[[0,0,10,10],[0,0,1,1]],"data":""}""")]
    [InlineData("""{"width":100000,"height":10,"rects":[],"data":""}""")]
    public void FramesThatDoNotFitAreRefused(string json)
    {
        using var doc = JsonDocument.Parse(json);
        Assert.Throws<InvalidDataException>(() => SimServeClient.ParseFrame(doc.RootElement));
    }

    [Theory]
    [InlineData("Rev", "rewind")]
    [InlineData("Fwd", "fastforward")]
    [InlineData("InstantReplay", "replay")]
    [InlineData("*", "options")]
    public void EveryKeyOfTheRemoteReachesTheSimulator(string key, string action)
    {
        Assert.True(RemoteKeyValidator.TryNormalizeSimulatorAction(key, out var got));
        Assert.Equal(action, got);
    }

    // ---- reload on save

    [Fact]
    public async Task SavingSeveralFilesReloadsOnceAndBuildOutputNever()
    {
        Directory.CreateDirectory(Path.Combine(_dir, "source"));
        Directory.CreateDirectory(Path.Combine(_dir, "dist"));
        using var watcher = new ChannelWatcher(_dir, TimeSpan.FromMilliseconds(200));
        var calls = new List<IReadOnlyList<string>>();
        watcher.Changed += f => { lock (calls) calls.Add(f); };

        File.WriteAllText(Path.Combine(_dir, "dist", "main.brs"), "x");
        File.WriteAllText(Path.Combine(_dir, "source", "main.brs.tmp"), "x");
        await Task.Delay(500);
        Assert.Empty(calls);

        for (var i = 0; i < 5; i++) File.WriteAllText(Path.Combine(_dir, "source", "main.brs"), $"' {i}");
        File.WriteAllText(Path.Combine(_dir, "manifest"), "title=x");
        await Until(() => { lock (calls) return calls.Count > 0; }, "the change is noticed");
        await Task.Delay(400);
        Assert.Equal(["manifest", Path.Combine("source", "main.brs")], Assert.Single(calls));
    }

    // ---- debug console

    [Fact]
    public async Task TheDebugConsoleStreamsLinesPromptsAndCommands()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        using var console = new RokuDebugConsole();
        var lines = new List<string>();
        var states = new List<(DebugConsoleState, string?)>();
        console.LineReceived += l => { lock (lines) lines.Add(l); };
        console.StateChanged += (s, why) => { lock (states) states.Add((s, why)); };

        await Assert.ThrowsAsync<InvalidOperationException>(() => console.SendAsync("bt"));
        var accept = listener.AcceptTcpClientAsync();
        await console.StartAsync("127.0.0.1", port);
        using var roku = await accept;
        var stream = roku.GetStream();
        async Task Say(string text) => await stream.WriteAsync(Encoding.UTF8.GetBytes(text));

        // A line in two parts, one with colour and a serial number, and a prompt without a line end
        await Say("------ Running dev 'Demo' ");
        await Say("main ------\r\n\x1b[31m<serial-number>X0123456789</serial-number>\x1b[0m\r\n");
        await Say("Brightscript Debugger> ");
        await Until(() => { lock (lines) return lines.Contains("Brightscript Debugger> "); }, "the prompt shows without a line end");
        Assert.Equal(["------ Running dev 'Demo' main ------", "<serial-number>[REDACTED]</serial-number>", "Brightscript Debugger> "], lines);

        await console.SendAsync("print m.top\r\nexit");
        await console.SendAsync(RokuDebugConsole.BreakCommand);
        var got = new byte[64];
        var n = 0;
        while (n < 20) n += await stream.ReadAsync(got.AsMemory(n)).AsTask().WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal("print m.top  exit\r\n\x03", Encoding.UTF8.GetString(got, 0, n));

        roku.Close();
        await Until(() => console.State == DebugConsoleState.Stopped, "the end is noticed");
        await Until(() => { lock (states) return states.Count == 3; }, "and told");
        Assert.Equal([DebugConsoleState.Connecting, DebugConsoleState.Connected, DebugConsoleState.Stopped], states.Select(s => s.Item1));
        Assert.NotNull(states[2].Item2);
    }

    [Fact]
    public async Task TheDebugConsoleStopsSilentlyAndRefusesTheInternet()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        using var console = new RokuDebugConsole();
        await console.StartAsync("127.0.0.1", ((IPEndPoint)listener.LocalEndpoint).Port);
        string? why = "not called";
        console.StateChanged += (_, w) => why = w;
        console.Stop();
        Assert.Equal((DebugConsoleState.Stopped, (string?)null), (console.State, why));
        foreach (var host in new[] { "8.8.8.8", "169.254.169.254", "example.com" })
        {
            await Assert.ThrowsAsync<InvalidOperationException>(() => console.StartAsync(host));
            Assert.Equal(DebugConsoleState.Stopped, console.State);
        }
    }

    [Fact]
    public void ANameThatLeadsOutOfTheNetworkIsRefused()
    {
        Assert.Equal(IPAddress.Parse("192.168.0.7"), LanHostValidator.PickChecked("roku.local", [IPAddress.Parse("fe80::1"), IPAddress.Parse("192.168.0.7")]));
        Assert.Throws<InvalidOperationException>(() => LanHostValidator.PickChecked("roku.local", [IPAddress.Parse("192.168.0.7"), IPAddress.Parse("8.8.8.8")]));
        Assert.Throws<InvalidOperationException>(() => LanHostValidator.PickChecked("roku.local", [IPAddress.Parse("fe80::1")]));
    }

    // ---- remote

    [Fact]
    public async Task RemoteKeysGoToTheRokuInOrderAndARefusalIsExplained()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        var requests = new List<string>();
        var answer = "200 OK";
        _ = Task.Run(async () =>
        {
            while (true)
            {
                using var client = await listener.AcceptTcpClientAsync();
                using var reader = new StreamReader(client.GetStream());
                var first = await reader.ReadLineAsync();
                while (!string.IsNullOrEmpty(await reader.ReadLineAsync())) { }
                lock (requests) requests.Add(first!);
                await client.GetStream().WriteAsync(Encoding.ASCII.GetBytes($"HTTP/1.1 {answer}\r\nContent-Length: 0\r\nConnection: close\r\nLocation: http://8.8.8.8/\r\n\r\n"));
            }
        });
        using var ecp = new RokuEcpClient();
        foreach (var key in new[] { "Down", "ok", "*" }) Assert.True((await ecp.KeypressAsync("127.0.0.1", key, port)).Ok);
        Assert.True((await ecp.LaunchDevAsync("127.0.0.1", port, ("a b&c", "movie"))).Ok);
        Assert.Equal(["POST /keypress/Down HTTP/1.1", "POST /keypress/Select HTTP/1.1", "POST /keypress/Options HTTP/1.1", "POST /launch/dev?contentId=a%20b%26c&mediaType=movie HTTP/1.1"], requests);

        answer = "403 Forbidden";
        Assert.Contains("Control by mobile apps", (await ecp.KeypressAsync("127.0.0.1", "Home", port)).Error);
        answer = "302 Found";
        Assert.False((await ecp.KeypressAsync("127.0.0.1", "Home", port)).Ok);
        Assert.False((await ecp.KeypressAsync("127.0.0.1", "../launch/1", port)).Ok);
        Assert.False((await ecp.KeypressAsync("8.8.8.8", "Home", port)).Ok);
        Assert.Equal(6, requests.Count);
    }

    // ---- settings

    [Fact]
    [SupportedOSPlatform("windows")]
    public void ADevPasswordIsStoredOnlyEncryptedAndCanBeForgotten()
    {
        var file = Path.Combine(_dir, "sub", "studio.json");
        var store = new StudioSettingsStore(file);
        Assert.Null(store.ReadDevPassword("192.168.0.7"));
        store.RememberDevPassword("192.168.0.7", "NeverOnDisk-ä1");
        store.Settings.LastDeviceHost = "192.168.0.7";
        Assert.Null(store.Save());

        var onDisk = File.ReadAllText(file);
        Assert.DoesNotContain("NeverOnDisk", onDisk);
        Assert.DoesNotContain(Convert.ToBase64String(Encoding.UTF8.GetBytes("NeverOnDisk-ä1")), onDisk);
        Assert.Single(Directory.GetFiles(Path.GetDirectoryName(file)!));

        var again = new StudioSettingsStore(file);
        Assert.Equal("NeverOnDisk-ä1", again.ReadDevPassword("192.168.0.7"));
        Assert.Null(again.ReadDevPassword("192.168.0.8"));
        again.Settings.ProtectedDevPasswords["192.168.0.8"] = "bm90IGVuY3J5cHRlZA==";
        Assert.Null(again.ReadDevPassword("192.168.0.8"));
        Assert.True(again.ForgetDevPassword("192.168.0.7"));
        Assert.Null(again.Save());
        Assert.Null(new StudioSettingsStore(file).ReadDevPassword("192.168.0.7"));
    }

    [Fact]
    public void ADamagedSettingsFileDoesNotStopTheStudio()
    {
        var file = Path.Combine(_dir, "studio.json");
        File.WriteAllText(file, "{ \"AutoReload\": tr");
        Assert.False(new StudioSettingsStore(file).Settings.AutoReload);
        File.WriteAllText(file, "{ \"AutoReload\": true, \"ProtectedDevPasswords\": null }");
        var store = new StudioSettingsStore(file);
        Assert.True(store.Settings.AutoReload);
        Assert.Empty(store.Settings.ProtectedDevPasswords);
    }
}
