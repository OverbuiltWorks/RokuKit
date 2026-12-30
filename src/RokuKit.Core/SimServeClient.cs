using System.Collections.Concurrent;
using System.ComponentModel;
using System.Diagnostics;
using System.IO.Compression;
using System.Text;
using System.Text.Json;

namespace RokuKit.Core;

/// <summary>One thing done to a running simulated channel: a remote key or a deep link.</summary>
public sealed record SimAction(string Action, string? ContentId = null, string? MediaType = null)
{
    public static SimAction DeepLink(string contentId, string mediaType) => new("deeplink", contentId, mediaType);

    public Dictionary<string, object> ToStep()
    {
        var step = new Dictionary<string, object> { ["action"] = Action };
        if (ContentId is not null) step["contentId"] = ContentId;
        if (MediaType is not null) step["mediaType"] = MediaType;
        return step;
    }
}

public readonly record struct SimRect(int X, int Y, int Width, int Height);

/// <summary>Changed parts of the picture. <see cref="Pixels"/> holds them one after the other, row by row, as BGRA.</summary>
public sealed record SimFrameUpdate(int Width, int Height, IReadOnlyList<SimRect> Rects, byte[] Pixels)
{
    public bool IsFullFrame => Rects.Count == 1 && Rects[0] == new SimRect(0, 0, Width, Height);
}

public sealed record SimLogLine(string Line, bool IsError);

public sealed record SimEnded(string Reason, string? Error);

public sealed record SimReply(
    bool Ok,
    string? Error,
    bool Running,
    string Engine,
    string Scene,
    string Focus,
    double ElapsedMs,
    int DesignWidth,
    int DesignHeight,
    SimTreeNode? Tree);

/// <summary>A node of the running scene. <see cref="Bounds"/> is in the channel's design coordinates.</summary>
public sealed record SimTreeNode(
    string Type,
    string Id,
    string Text,
    string Uri,
    string State,
    bool Visible,
    bool Focused,
    double Opacity,
    (double X, double Y, double Width, double Height)? Bounds,
    IReadOnlyList<SimTreeNode> Children,
    int MoreChildren);

/// <summary>
/// Keeps one simulated channel running in <c>rokukit serve-sim</c>. Keys go to the live channel and only the pixels that changed come
/// back, so nothing is compiled or replayed between two key presses. Events are raised on a background thread, in order.
/// </summary>
public sealed class SimServeClient : IDisposable
{
    private readonly string _node;
    private readonly string _cli;
    private readonly ConcurrentDictionary<long, TaskCompletionSource<SimReply>> _waiting = new();
    private readonly SemaphoreSlim _starting = new(1, 1);
    private readonly Lock _writeLock = new();
    private Process? _process;
    private long _nextId;
    private volatile bool _disposed;

    public SimServeClient(string cliScriptPath, string nodeExecutable)
    {
        _cli = cliScriptPath;
        _node = nodeExecutable;
    }

    public event Action<SimFrameUpdate>? FrameReceived;
    public event Action<IReadOnlyList<SimLogLine>>? LogReceived;
    public event Action<IReadOnlyList<string>>? LayoutChanged;
    public event Action<SimEnded>? Ended;

    /// <summary>The process id of the worker, or null while none runs.</summary>
    public int? WorkerProcessId
    {
        get
        {
            try
            {
                return _process is { HasExited: false } p ? p.Id : null;
            }
            catch (InvalidOperationException)
            {
                return null;
            }
        }
    }

    /// <summary>
    /// Compiles and starts a channel, and repeats <paramref name="replay"/> in it. When it does not compile, a channel that runs already
    /// goes on running and the reply says why.
    /// </summary>
    public Task<SimReply> StartAsync(
        string projectDir,
        int width,
        int height,
        (string ContentId, string MediaType)? launch = null,
        IReadOnlyList<SimAction>? replay = null,
        bool keepRegistry = false,
        CancellationToken ct = default)
    {
        var request = new Dictionary<string, object?>
        {
            ["cmd"] = "start",
            ["projectDir"] = Path.GetFullPath(projectDir),
            ["width"] = width,
            ["height"] = height,
            ["keepRegistry"] = keepRegistry,
        };
        if (launch is { } link)
        {
            request["launch"] = new Dictionary<string, object?> { ["contentId"] = link.ContentId, ["mediaType"] = link.MediaType };
        }
        if (replay is { Count: > 0 })
        {
            request["replay"] = replay.Select(a => a.ToStep()).ToList();
        }
        return SendAsync(request, TimeSpan.FromSeconds(60), ct);
    }

    public Task<SimReply> KeyAsync(string simAction, CancellationToken ct = default)
        => SendAsync(new() { ["cmd"] = "key", ["key"] = simAction }, TimeSpan.FromSeconds(30), ct);

    public Task<SimReply> DeepLinkAsync(string contentId, string mediaType, CancellationToken ct = default)
        => SendAsync(new() { ["cmd"] = "deeplink", ["contentId"] = contentId, ["mediaType"] = mediaType }, TimeSpan.FromSeconds(30), ct);

    public Task<SimReply> TreeAsync(CancellationToken ct = default)
        => SendAsync(new() { ["cmd"] = "tree" }, TimeSpan.FromSeconds(30), ct);

    public Task<SimReply> StopAsync(CancellationToken ct = default)
        => WorkerProcessId is null
            ? Task.FromResult(new SimReply(true, null, false, "", "", "", 0, 0, 0, null))
            : SendAsync(new() { ["cmd"] = "stop" }, TimeSpan.FromSeconds(10), ct);

    private async Task<SimReply> SendAsync(Dictionary<string, object?> request, TimeSpan timeout, CancellationToken ct)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        var process = await EnsureWorkerAsync(ct).ConfigureAwait(false);
        var id = Interlocked.Increment(ref _nextId);
        request["id"] = id;
        var answer = new TaskCompletionSource<SimReply>(TaskCreationOptions.RunContinuationsAsynchronously);
        _waiting[id] = answer;
        try
        {
            var line = JsonSerializer.Serialize(request);
            lock (_writeLock)
            {
                process.StandardInput.WriteLine(line);
                process.StandardInput.Flush();
            }
            if (process.HasExited)
            {
                throw new InvalidOperationException("The simulator process ended unexpectedly.");
            }
            return await answer.Task.WaitAsync(timeout, ct).ConfigureAwait(false);
        }
        catch (IOException ex)
        {
            throw new InvalidOperationException("The simulator process ended unexpectedly.", ex);
        }
        catch (TimeoutException)
        {
            // Whatever hangs in there, the next request gets a fresh worker.
            Kill(process);
            throw new TimeoutException($"The simulator did not answer within {timeout.TotalSeconds:0} s and was stopped.");
        }
        finally
        {
            _waiting.TryRemove(id, out _);
        }
    }

    private async Task<Process> EnsureWorkerAsync(CancellationToken ct)
    {
        await _starting.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_process is { HasExited: false } running)
            {
                return running;
            }
            _process?.Dispose();
            _process = null;
            if (!File.Exists(_cli))
            {
                throw new FileNotFoundException($"RokuKit runtime CLI not found at {_cli}. Build runtime/ first.", _cli);
            }
            var psi = new ProcessStartInfo
            {
                FileName = _node,
                UseShellExecute = false,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
                StandardInputEncoding = new UTF8Encoding(false),
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8,
            };
            psi.ArgumentList.Add(_cli);
            psi.ArgumentList.Add("serve-sim");
            psi.Environment.Remove("ROKUKIT_DEV_PASSWORD");
            psi.Environment.Remove("ROKUKIT_SIGNING_PASSWORD");
            var process = new Process { StartInfo = psi };
            try
            {
                process.Start();
            }
            catch (Win32Exception ex) when (ex.NativeErrorCode is 2 or 3)
            {
                process.Dispose();
                throw new InvalidOperationException(
                    $"Node.js was not found ('{_node}'). Install Node.js 20+ from https://nodejs.org, ensure 'node' is on your PATH, and restart RokuKit.", ex);
            }
            WindowsJobObject.TryAssign(process);
            _process = process;
            _ = Task.Run(() => ReadAsync(process), CancellationToken.None);
            _ = Task.Run(() => DrainErrorsAsync(process), CancellationToken.None);
            return process;
        }
        finally
        {
            _starting.Release();
        }
    }

    private async Task DrainErrorsAsync(Process process)
    {
        try
        {
            while (await process.StandardError.ReadLineAsync().ConfigureAwait(false) is { } line)
            {
                if (!string.IsNullOrWhiteSpace(line))
                {
                    LogReceived?.Invoke([new SimLogLine(line.Length > 2000 ? line[..2000] : line, true)]);
                }
            }
        }
        catch (Exception ex) when (ex is IOException or ObjectDisposedException or InvalidOperationException)
        {
            // the worker is gone
        }
    }

    private async Task ReadAsync(Process process)
    {
        try
        {
            while (await process.StandardOutput.ReadLineAsync().ConfigureAwait(false) is { } line)
            {
                if (line.Length > 0)
                {
                    Handle(line);
                }
            }
        }
        catch (Exception ex) when (ex is IOException or ObjectDisposedException or InvalidOperationException)
        {
            // the worker is gone
        }
        foreach (var id in _waiting.Keys)
        {
            if (_waiting.TryRemove(id, out var w))
            {
                w.TrySetException(new InvalidOperationException("The simulator process ended unexpectedly."));
            }
        }
        if (!_disposed)
        {
            Ended?.Invoke(new SimEnded("worker", "The simulator process ended."));
        }
    }

    private void Handle(string line)
    {
        try
        {
            using var doc = JsonDocument.Parse(line, new JsonDocumentOptions { MaxDepth = 256 });
            var root = doc.RootElement;
            if (!root.TryGetProperty("event", out var name))
            {
                if (root.TryGetProperty("id", out var idValue) && idValue.TryGetInt64(out var id) && _waiting.TryRemove(id, out var w))
                {
                    w.TrySetResult(ParseReply(root));
                }
                return;
            }
            switch (name.GetString())
            {
                case "frame":
                    FrameReceived?.Invoke(ParseFrame(root));
                    break;
                case "log":
                    LogReceived?.Invoke([.. root.GetProperty("lines").EnumerateArray().Select(l => new SimLogLine(Str(l, "line"), Flag(l, "error")))]);
                    break;
                case "layout":
                    LayoutChanged?.Invoke([.. root.GetProperty("problems").EnumerateArray().Select(p => p.GetString() ?? "")]);
                    break;
                case "ended":
                    Ended?.Invoke(new SimEnded(Str(root, "reason"), root.TryGetProperty("error", out var e) ? e.GetString() : null));
                    break;
            }
        }
        catch (Exception ex) when (ex is JsonException or KeyNotFoundException or InvalidOperationException or FormatException or InvalidDataException)
        {
            LogReceived?.Invoke([new SimLogLine($"RokuKit could not read a message of the simulator: {ex.Message}", true)]);
        }
    }

    internal static SimFrameUpdate ParseFrame(JsonElement root)
    {
        var width = root.GetProperty("width").GetInt32();
        var height = root.GetProperty("height").GetInt32();
        if (width is < 1 or > 4096 || height is < 1 or > 4096)
        {
            throw new InvalidDataException($"Frame size {width}x{height} is not possible.");
        }
        var rects = new List<SimRect>();
        long pixels = 0;
        foreach (var r in root.GetProperty("rects").EnumerateArray())
        {
            var rect = new SimRect(r[0].GetInt32(), r[1].GetInt32(), r[2].GetInt32(), r[3].GetInt32());
            if (rect.X < 0 || rect.Y < 0 || rect.Width < 1 || rect.Height < 1 || rect.X + rect.Width > width || rect.Y + rect.Height > height)
            {
                throw new InvalidDataException("A frame rectangle lies outside the frame.");
            }
            pixels += (long)rect.Width * rect.Height;
            rects.Add(rect);
        }
        if (pixels > (long)width * height)
        {
            throw new InvalidDataException("Frame rectangles overlap.");
        }
        var data = new byte[pixels * 4];
        using (var zlib = new ZLibStream(new MemoryStream(root.GetProperty("data").GetBytesFromBase64()), CompressionMode.Decompress))
        {
            zlib.ReadExactly(data);
        }
        // RGBA to BGRA
        for (var i = 0; i < data.Length; i += 4)
        {
            (data[i], data[i + 2]) = (data[i + 2], data[i]);
        }
        return new SimFrameUpdate(width, height, rects, data);
    }

    internal static SimReply ParseReply(JsonElement root)
    {
        var design = root.TryGetProperty("design", out var d) && d.ValueKind == JsonValueKind.Object ? d : default;
        return new SimReply(
            Flag(root, "ok"),
            root.TryGetProperty("error", out var e) ? e.GetString() : null,
            Flag(root, "running"),
            Str(root, "engine"),
            Str(root, "scene"),
            Str(root, "focus"),
            Num(root, "ms") ?? 0,
            design.ValueKind == JsonValueKind.Object ? (int)(Num(design, "w") ?? 0) : 0,
            design.ValueKind == JsonValueKind.Object ? (int)(Num(design, "h") ?? 0) : 0,
            root.TryGetProperty("tree", out var tree) && tree.ValueKind == JsonValueKind.Object ? ParseNode(tree) : null);
    }

    private static SimTreeNode ParseNode(JsonElement n)
    {
        (double, double, double, double)? bounds = null;
        if (n.TryGetProperty("rect", out var r) && r.ValueKind == JsonValueKind.Array && r.GetArrayLength() == 4)
        {
            // A scene can put a node at NaN, which JSON writes as null.
            double At(int i) => r[i].ValueKind == JsonValueKind.Number ? r[i].GetDouble() : 0;
            bounds = (At(0), At(1), At(2), At(3));
        }
        var children = n.TryGetProperty("children", out var c) && c.ValueKind == JsonValueKind.Array
            ? c.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.Object).Select(ParseNode).ToList()
            : [];
        return new SimTreeNode(
            Str(n, "type"), Str(n, "id"), Str(n, "text"), Str(n, "uri"), Str(n, "state"),
            !(n.TryGetProperty("visible", out var v) && v.ValueKind == JsonValueKind.False),
            Flag(n, "focused"), Num(n, "opacity") ?? 1, bounds, children, (int)(Num(n, "more") ?? 0));
    }

    private static string Str(JsonElement e, string name) => e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() ?? "" : "";
    private static bool Flag(JsonElement e, string name) => e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.True;
    private static double? Num(JsonElement e, string name) => e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetDouble() : null;

    private static void Kill(Process process)
    {
        try
        {
            process.Kill(entireProcessTree: true);
        }
        catch (Exception ex) when (ex is InvalidOperationException or Win32Exception)
        {
            // gone already
        }
    }

    /// <summary>Lets the worker clean up its compiled copy of the channel, and ends it by force when it takes too long.</summary>
    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }
        _disposed = true;
        if (_process is not { } process)
        {
            return;
        }
        try
        {
            process.StandardInput.Close();
            if (!process.WaitForExit(2000))
            {
                Kill(process);
            }
        }
        catch (Exception ex) when (ex is IOException or InvalidOperationException)
        {
            Kill(process);
        }
        process.Dispose();
    }
}
