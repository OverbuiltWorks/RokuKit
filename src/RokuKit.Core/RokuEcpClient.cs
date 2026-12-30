using System.Net;
using System.Net.Sockets;

namespace RokuKit.Core;

/// <summary>
/// Remote keys and launches straight to a Roku's ECP port, over one open connection: a key press takes milliseconds and not the start of
/// a process. Only addresses in the local network are reachable, and redirects are not followed.
/// </summary>
public sealed class RokuEcpClient : IDisposable
{
    private readonly HttpClient _http;

    public RokuEcpClient()
    {
        var handler = new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            UseProxy = false,
            UseCookies = false,
            ConnectTimeout = TimeSpan.FromSeconds(3),
            PooledConnectionIdleTimeout = TimeSpan.FromSeconds(20),
            // The name is checked here, at the moment it is used, and the connection goes to the address that was checked.
            ConnectCallback = async (context, ct) =>
            {
                var address = await LanHostValidator.ResolveAsync(context.DnsEndPoint.Host, ct).ConfigureAwait(false);
                var socket = new Socket(address.AddressFamily, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
                try
                {
                    await socket.ConnectAsync(new IPEndPoint(address, context.DnsEndPoint.Port), ct).ConfigureAwait(false);
                    return new NetworkStream(socket, ownsSocket: true);
                }
                catch
                {
                    socket.Dispose();
                    throw;
                }
            },
        };
        _http = new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(5) };
    }

    public Task<DeviceActionDto> KeypressAsync(string host, string key, int port = 8060, CancellationToken ct = default)
        => RemoteKeyValidator.TryNormalizeEcpKey(key, out var safeKey)
            ? PostAsync("keypress", host, port, $"/keypress/{safeKey}", $"Sent {safeKey}", ct)
            : Task.FromResult(Failed("keypress", host, "Unsupported remote key."));

    /// <summary>Opens the sideloaded channel, with a deep link when given.</summary>
    public Task<DeviceActionDto> LaunchDevAsync(string host, int port = 8060, (string ContentId, string MediaType)? link = null, CancellationToken ct = default)
    {
        var query = link is { } l ? $"?contentId={Uri.EscapeDataString(l.ContentId)}&mediaType={Uri.EscapeDataString(l.MediaType)}" : string.Empty;
        return PostAsync("launch", host, port, $"/launch/dev{query}", link is null ? "Launched the dev channel" : $"Launched the dev channel with contentId={link.Value.ContentId}, mediaType={link.Value.MediaType}", ct);
    }

    private async Task<DeviceActionDto> PostAsync(string action, string host, int port, string pathAndQuery, string done, CancellationToken ct)
    {
        var check = LanHostValidator.Validate(host);
        if (!check.IsAllowed || !LanHostValidator.IsValidPort(port))
        {
            return Failed(action, host, check.ErrorMessage ?? "Invalid port.");
        }
        try
        {
            var name = check.NormalizedHost.Contains(':') ? $"[{check.NormalizedHost}]" : check.NormalizedHost;
            using var request = new HttpRequestMessage(HttpMethod.Post, new Uri($"http://{name}:{port}{pathAndQuery}")) { Content = new ByteArrayContent([]) };
            using var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
            if (response.IsSuccessStatusCode)
            {
                return new DeviceActionDto { Ok = true, Action = action, Host = host, StatusCode = (int)response.StatusCode, Message = done };
            }
            var error = response.StatusCode == HttpStatusCode.Forbidden
                ? "The Roku refuses network control. On the Roku, open Settings > System > Advanced system settings > Control by mobile apps and allow network access."
                : $"The Roku answered HTTP {(int)response.StatusCode}.";
            return Failed(action, host, error, (int)response.StatusCode);
        }
        catch (Exception ex) when (ex is HttpRequestException or SocketException or InvalidOperationException)
        {
            return Failed(action, host, $"No connection to {host}:{port}: {(ex.InnerException ?? ex).Message}");
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return Failed(action, host, $"No answer from {host}:{port}.");
        }
    }

    private static DeviceActionDto Failed(string action, string host, string error, int? status = null)
        => new() { Ok = false, Action = action, Host = host, Error = error, StatusCode = status };

    public void Dispose() => _http.Dispose();
}
