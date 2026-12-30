using System.Net;
using System.Net.Sockets;
using System.Text;

namespace RokuKit.Core;

public enum DebugConsoleState
{
    Stopped,
    Connecting,
    Connected,
}

/// <summary>
/// The debug console of a developer-mode Roku (TCP port 8085), open for as long as the user wants: lines arrive as the Roku prints them,
/// and commands go to the BrightScript debugger. Only addresses in the local network are reachable. Events come on a background thread.
/// </summary>
public sealed class RokuDebugConsole : IDisposable
{
    public const int MaxLineLength = 8192;

    /// <summary>Ctrl+C: stops the running channel and opens the BrightScript debugger.</summary>
    public const string BreakCommand = "\x03";

    private static readonly TimeSpan PromptDelay = TimeSpan.FromMilliseconds(150);
    private readonly SemaphoreSlim _writing = new(1, 1);
    private readonly Lock _lock = new();
    private CancellationTokenSource? _cts;
    private TcpClient? _client;

    public event Action<string>? LineReceived;
    /// <summary>The new state, and why the connection ended if it was not the user's wish.</summary>
    public event Action<DebugConsoleState, string?>? StateChanged;

    public DebugConsoleState State { get; private set; }

    /// <summary>Connects. Throws when the address is refused or nobody answers; from then on lines arrive until <see cref="Stop"/>.</summary>
    public async Task StartAsync(string host, int port = 8085, TimeSpan? connectTimeout = null)
    {
        Stop();
        var cts = new CancellationTokenSource();
        lock (_lock)
        {
            _cts = cts;
        }
        SetState(cts, DebugConsoleState.Connecting, null);
        TcpClient? client = null;
        try
        {
            if (!LanHostValidator.IsValidPort(port))
            {
                throw new InvalidOperationException("Invalid port.");
            }
            var timeout = connectTimeout ?? TimeSpan.FromSeconds(5);
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(cts.Token);
            limit.CancelAfter(timeout);
            try
            {
                var address = await LanHostValidator.ResolveAsync(host, limit.Token).ConfigureAwait(false);
                client = new TcpClient(address.AddressFamily) { NoDelay = true };
                await client.ConnectAsync(new IPEndPoint(address, port), limit.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (!cts.IsCancellationRequested)
            {
                throw new TimeoutException($"No answer from {host}:{port}. Is the Roku on, in this network, and in developer mode?");
            }
            catch (SocketException ex)
            {
                throw new InvalidOperationException($"Could not open the debug console at {host}:{port}: {ex.Message}", ex);
            }
            lock (_lock)
            {
                cts.Token.ThrowIfCancellationRequested();
                _client = client;
            }
        }
        catch
        {
            client?.Dispose();
            SetState(cts, DebugConsoleState.Stopped, null);
            throw;
        }
        SetState(cts, DebugConsoleState.Connected, null);
        _ = Task.Run(() => ReadAsync(client, cts), CancellationToken.None);
    }

    /// <summary>Sends one command, for example <c>cont</c>, <c>bt</c>, <c>var</c> or <c>print m.top</c>.</summary>
    public async Task SendAsync(string command)
    {
        TcpClient client;
        CancellationToken ct;
        lock (_lock)
        {
            if (_client is null || _cts is null || State != DebugConsoleState.Connected)
            {
                throw new InvalidOperationException("The debug console is not connected. Start the log first.");
            }
            (client, ct) = (_client, _cts.Token);
        }
        var text = command == BreakCommand ? command : command.Replace("\r", " ").Replace("\n", " ") + "\r\n";
        await _writing.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await client.GetStream().WriteAsync(Encoding.UTF8.GetBytes(text), ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is IOException or ObjectDisposedException or SocketException)
        {
            throw new InvalidOperationException("The Roku closed the debug console.", ex);
        }
        finally
        {
            _writing.Release();
        }
    }

    private async Task ReadAsync(TcpClient client, CancellationTokenSource cts)
    {
        string? why = null;
        var pending = new StringBuilder();
        var decoder = Encoding.UTF8.GetDecoder();
        var bytes = new byte[16 * 1024];
        var chars = new char[Encoding.UTF8.GetMaxCharCount(bytes.Length)];
        void Flush()
        {
            if (cts.IsCancellationRequested) return;
            LineReceived?.Invoke(DeviceLogSanitizer.Clean(pending.ToString()));
            pending.Clear();
        }
        try
        {
            var stream = client.GetStream();
            var read = stream.ReadAsync(bytes, cts.Token).AsTask();
            while (true)
            {
                // The debugger's prompt has no line end: show what is there when nothing follows.
                if (pending.Length > 0 && await Task.WhenAny(read, Task.Delay(PromptDelay, cts.Token)).ConfigureAwait(false) != read)
                {
                    cts.Token.ThrowIfCancellationRequested();
                    Flush();
                }
                var n = await read.ConfigureAwait(false);
                if (n == 0)
                {
                    why = "The Roku closed the debug console.";
                    break;
                }
                var count = decoder.GetChars(bytes, 0, n, chars, 0);
                for (var i = 0; i < count; i++)
                {
                    if (chars[i] == '\n') Flush();
                    else if (chars[i] != '\r') pending.Append(chars[i]);
                    if (pending.Length >= MaxLineLength) Flush();
                }
                read = stream.ReadAsync(bytes, cts.Token).AsTask();
            }
            if (pending.Length > 0) Flush();
        }
        catch (OperationCanceledException)
        {
            // stopped by the user
        }
        catch (Exception ex) when (ex is IOException or ObjectDisposedException or SocketException)
        {
            why = $"The connection to the Roku was lost: {ex.Message}";
        }
        client.Dispose();
        SetState(cts, DebugConsoleState.Stopped, why);
    }

    /// <summary>Tells about a change, unless a newer connection has taken over.</summary>
    private void SetState(CancellationTokenSource owner, DebugConsoleState state, string? why)
    {
        lock (_lock)
        {
            if (_cts != owner) return;
            State = state;
            if (state == DebugConsoleState.Stopped)
            {
                _cts = null;
                _client = null;
            }
        }
        StateChanged?.Invoke(state, why);
    }

    public void Stop()
    {
        CancellationTokenSource? cts;
        TcpClient? client;
        lock (_lock)
        {
            (cts, client) = (_cts, _client);
            (_cts, _client) = (null, null);
            State = DebugConsoleState.Stopped;
        }
        if (cts is null) return;
        cts.Cancel();
        client?.Dispose();
        StateChanged?.Invoke(DebugConsoleState.Stopped, null);
    }

    public void Dispose() => Stop();
}
