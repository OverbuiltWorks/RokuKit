using System.Collections.ObjectModel;
using System.ComponentModel;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Threading;
using RokuKit.Core;

namespace RokuKit.App;

/// <summary>A Roku in the local network, as a card.</summary>
public sealed class DeviceCard(string host, int ecpPort) : INotifyPropertyChanged
{
    private bool _isSelected;

    public event PropertyChangedEventHandler? PropertyChanged;

    public string Host { get; } = host;
    public int EcpPort { get; } = ecpPort;
    public required string Name { get; init; }
    public required string Model { get; init; }
    public required string Version { get; init; }
    public string Address => $"{Host}{(EcpPort == 8060 ? string.Empty : $":{EcpPort}")}{(Version.Length == 0 ? string.Empty : $"  OS {Version}")}";
    public required bool? DeveloperMode { get; init; }
    public string Badge => DeveloperMode switch { true => "DEV MODE", false => "Dev mode off", null => "No answer" };
    public string BadgeHint => DeveloperMode switch
    {
        true => "Ready for sideloading.",
        false => "To turn on developer mode, press on the Roku remote: Home 3 times, Up 2 times, Right, Left, Right, Left, Right.",
        null => "It was found, but does not answer questions about itself. Check Settings > System > Advanced system settings > Control by mobile apps.",
    };
    public required Brush BadgeForeground { get; init; }
    public required Brush BadgeBackground { get; init; }

    public bool IsSelected
    {
        get => _isSelected;
        set
        {
            if (_isSelected == value) return;
            _isSelected = value;
            PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(IsSelected)));
        }
    }
}

/// <summary>Physical Rokus: finding them, sideloading, remote, live log and debugger.</summary>
public partial class MainWindow
{
    private const int MaxDeviceLogLines = 5000;

    private readonly ObservableCollection<DeviceCard> _deviceCards = [];
    private readonly RokuEcpClient _ecp = new();
    private readonly RokuDebugConsole _console = new();
    private readonly List<string> _deviceLog = [];
    private readonly List<string> _deviceLogNew = [];
    private readonly DispatcherTimer _logTimer = new(DispatcherPriority.Background) { Interval = TimeSpan.FromMilliseconds(80) };
    private readonly Lock _logLock = new();
    private readonly List<string> _debuggerHistory = [];
    private readonly SemaphoreSlim _remoteLock = new(1, 1);
    private int _debuggerHistoryAt;
    private bool _scanned;
    private bool _scanning;

    private void InitializeDevice()
    {
        DeviceCards.ItemsSource = _deviceCards;
        _logTimer.Tick += (_, _) => FlushDeviceLog();
        _logTimer.Start();
        _console.LineReceived += AppendDeviceLog;
        _console.StateChanged += (_, why) => Dispatcher.BeginInvoke(() => ShowLogState(_console.State, why));
        if (_store.Settings.LastDeviceHost is { Length: > 0 } host)
        {
            DeviceHostBox.Text = host;
            LoadRememberedPassword();
        }
    }

    private void DisposeDevice()
    {
        _logTimer.Stop();
        _console.Dispose();
        _ecp.Dispose();
    }

    // ---- finding devices

    private void OnDeviceTabOpened()
    {
        if (_scanned) return;
        _scanned = true;
        _ = ScanAsync();
    }

    private async void DiscoverLanBtn_Click(object sender, RoutedEventArgs e) => await ScanAsync();

    /// <summary>Looks for Rokus without blocking anything else in the Studio.</summary>
    private async Task ScanAsync()
    {
        if (_scanning) return;
        _scanning = true;
        DiscoverLanBtn.IsEnabled = false;
        DeviceScanText.Text = "Looking for Rokus in your network...";
        try
        {
            var res = await _bridge.DiscoverDevicesAsync(2500);
            var selected = DeviceHostBox.Text.Trim();
            _deviceCards.Clear();
            foreach (var d in res.Devices.OrderByDescending(d => d.DeveloperEnabled == true).ThenBy(d => d.DeviceName ?? d.ModelName ?? d.Ip, StringComparer.CurrentCultureIgnoreCase))
            {
                _deviceCards.Add(MakeCard(d.Ip, d.Port, d.DeviceName, d.ModelName, d.ModelNumber, d.SoftwareVersion, d.DeveloperEnabled));
            }
            if (_deviceCards.Count == 0)
            {
                DeviceScanText.Text = "No Roku answered. Is it on, and in the same network as this computer? A guest Wi-Fi or VPN hides it. You can also type its address under Manual IP.";
                if (selected.Length == 0) ManualIpToggle.IsChecked = true;
                return;
            }
            DeviceScanText.Text = $"{FormatCount(_deviceCards.Count, "Roku", "Rokus")} found. Click one to use it.";
            var pick = _deviceCards.FirstOrDefault(c => string.Equals(c.Host, selected, StringComparison.OrdinalIgnoreCase));
            // One device in developer mode needs no question. An address typed by hand stays.
            if (pick is null && selected.Length == 0 && _deviceCards.Count(c => c.DeveloperMode == true) == 1) pick = _deviceCards.First(c => c.DeveloperMode == true);
            if (pick is not null) UseDevice(pick);
        }
        catch (Exception ex) when (ex is InvalidOperationException or IOException or TimeoutException or OperationCanceledException)
        {
            DeviceScanText.Text = $"The search failed: {ex.Message}";
        }
        finally
        {
            _scanning = false;
            DiscoverLanBtn.IsEnabled = true;
        }
    }

    private DeviceCard MakeCard(string host, int port, string? name, string? model, string? number, string? version, bool? devMode)
    {
        var details = string.Join("  ", new[] { model, number }.Where(s => !string.IsNullOrWhiteSpace(s)));
        return new DeviceCard(host, port)
        {
            Name = !string.IsNullOrWhiteSpace(name) ? name : !string.IsNullOrWhiteSpace(model) ? model : "Roku",
            Model = details.Length == 0 ? "Unknown model" : details,
            Version = version ?? string.Empty,
            DeveloperMode = devMode,
            BadgeForeground = (Brush)FindResource(devMode == true ? "SuccessBrush" : devMode == false ? "TextMutedBrush" : "WarningBrush"),
            BadgeBackground = (Brush)FindResource(devMode == true ? "SuccessSoftBrush" : devMode == false ? "CardElevatedBrush" : "WarningSoftBrush"),
        };
    }

    private void DeviceCard_Checked(object sender, RoutedEventArgs e)
    {
        if (sender is RadioButton { DataContext: DeviceCard card }) UseDevice(card);
    }

    private void UseDevice(DeviceCard card)
    {
        card.IsSelected = true;
        DeviceHostBox.Text = card.Host;
        DeviceEcpPortBox.Text = card.EcpPort.ToString(System.Globalization.CultureInfo.InvariantCulture);
        DeviceSummaryText.Text = $"{card.Name}\n{card.Model}\n{card.Address}{(card.DeveloperMode == false ? $"\n{card.BadgeHint}" : string.Empty)}";
        OnHostChanged();
        StatusText.Text = $"Using {card.Name}";
    }

    private string _host = string.Empty;

    private void DeviceHostBox_LostKeyboardFocus(object sender, KeyboardFocusChangedEventArgs e)
    {
        var typed = DeviceHostBox.Text.Trim();
        foreach (var c in _deviceCards) c.IsSelected = string.Equals(c.Host, typed, StringComparison.OrdinalIgnoreCase);
        OnHostChanged();
    }

    /// <summary>Another Roku: its own password, and no log of the one before.</summary>
    private void OnHostChanged()
    {
        var host = DeviceHostBox.Text.Trim();
        if (string.Equals(host, _host, StringComparison.OrdinalIgnoreCase)) return;
        _host = host;
        if (_console.State != DebugConsoleState.Stopped)
        {
            _console.Stop();
            AppendDeviceLog("» Log stopped: another Roku was chosen.");
        }
        LoadRememberedPassword();
        _store.Settings.LastDeviceHost = host;
        SaveSettings();
    }

    /// <summary>The address in use, or null after saying what is wrong with it.</summary>
    private string? CheckedHost()
    {
        if (DeviceHostBox.Text.Trim().Length == 0)
        {
            DeviceNote("Choose a Roku first, or type its address under Manual IP.");
            return null;
        }
        var check = LanHostValidator.Validate(DeviceHostBox.Text.Trim());
        if (check.IsAllowed) return check.NormalizedHost;
        DeviceNote(check.ErrorMessage ?? "This address is not allowed.");
        return null;
    }

    private int? CheckedPort(TextBox box, string what)
    {
        if (int.TryParse(box.Text.Trim(), out var port) && LanHostValidator.IsValidPort(port)) return port;
        DeviceNote($"The {what} port under Manual IP is not a number from 1 to 65535.");
        return null;
    }

    private async void DeviceInfoBtn_Click(object sender, RoutedEventArgs e)
    {
        if (_isBusy || CheckedHost() is not { } host || CheckedPort(DeviceEcpPortBox, "remote") is not { } port) return;
        SetBusy(true, $"Asking {host} what it is...");
        try
        {
            var info = await _bridge.GetDeviceInfoAsync(host, port);
            if (!info.Ok)
            {
                DeviceNote($"{host} did not answer: {info.Error}");
                return;
            }
            if (_deviceCards.FirstOrDefault(c => string.Equals(c.Host, host, StringComparison.OrdinalIgnoreCase)) is { } old) _deviceCards.Remove(old);
            var card = MakeCard(host, port, info.DeviceName, info.ModelName, info.ModelNumber, info.SoftwareVersion, info.DeveloperEnabled);
            _deviceCards.Insert(0, card);
            UseDevice(card);
            DeviceScanText.Text = $"Connected to {card.Name}.";
            // Logs get shared, so the name stays out of them.
            AppendDeviceLog($"» {host}: {card.Model}, developer mode {(info.DeveloperEnabled ? "on" : "off")}");
            StatusText.Text = $"Connected to {card.Name}";
        }
        catch (Exception ex) when (ex is InvalidOperationException or IOException or TimeoutException or OperationCanceledException)
        {
            DeviceNote(ex.Message);
        }
        finally
        {
            SetBusy(false, StatusText.Text);
        }
    }

    // ---- password

    private bool _loadingPassword;

    private void LoadRememberedPassword()
    {
        _host = DeviceHostBox.Text.Trim();
        var saved = _store.ReadDevPassword(_host);
        _loadingPassword = true;
        RememberPasswordBox.IsChecked = saved is not null;
        _loadingPassword = false;
        DevicePasswordBox.Password = saved ?? string.Empty;
    }

    private void RememberPasswordBox_Changed(object sender, RoutedEventArgs e)
    {
        if (_loadingPassword || !IsLoaded) return;
        if (RememberPasswordBox.IsChecked == true)
        {
            if (TryRememberCurrentPassword())
            {
                StatusText.Text = "Saved password, encrypted for your Windows account";
            }
            else
            {
                StatusText.Text = "Enter a password and LAN Roku IP to save it encrypted for your Windows account";
            }
        }
        else
        {
            var host = DeviceHostBox.Text.Trim();
            if (_store.ForgetDevPassword(_host) | (host != _host && _store.ForgetDevPassword(host)))
            {
                SaveSettings();
                StatusText.Text = "The saved password was deleted";
            }
        }
    }

    private void DevicePasswordBox_LostFocus(object sender, RoutedEventArgs e)
    {
        if (_loadingPassword || !IsLoaded || RememberPasswordBox.IsChecked != true) return;
        TryRememberCurrentPassword();
    }

    private bool TryRememberCurrentPassword()
    {
        var password = DevicePasswordBox.Password;
        if (password.Length == 0) return false;
        var check = LanHostValidator.Validate(DeviceHostBox.Text.Trim());
        if (!check.IsAllowed || check.NormalizedHost is not { } host) return false;
        _host = host;
        if (_store.ReadDevPassword(host) == password) return true;
        _store.RememberDevPassword(host, password);
        SaveSettings();
        return true;
    }

    /// <summary>Called when the Roku took the password, so a typing error is never remembered.</summary>
    private void PasswordWorked(string host, string password)
    {
        if (RememberPasswordBox.IsChecked != true || _store.ReadDevPassword(host) == password) return;
        _store.RememberDevPassword(host, password);
        SaveSettings();
    }

    private string? NeededPassword(string what)
    {
        if (DevicePasswordBox.Password.Length > 0) return DevicePasswordBox.Password;
        DeviceNote($"Enter the Roku's developer password to {what}.");
        DevicePasswordBox.Focus();
        return null;
    }

    // ---- build and sideload

    private async void DeviceSideloadBtn_Click(object sender, RoutedEventArgs e)
    {
        if (_isBusy || CheckedHost() is not { } host || CheckedPort(DeviceDevPortBox, "installer") is not { } port) return;
        if (NeededPassword("sideload") is not { } password) return;
        var projectDir = GetProjectDir();
        if (!Directory.Exists(projectDir))
        {
            DeviceNote("Select a valid channel project folder first.");
            return;
        }
        SetBusy(true, "Building the channel...");
        try
        {
            // Always a new build: an older zip would put yesterday's code on the Roku.
            var built = await _bridge.BuildChannelAsync(projectDir);
            if (!built.Ok)
            {
                DeviceNote($"The channel does not build: {built.Error}");
                foreach (var d in built.Diagnostics.Where(d => d.Severity == "error").Take(20)) AppendDeviceLog($"»   {d.File}:{d.Line} {d.Message}");
                return;
            }
            // Listening before it starts shows the first lines as well.
            if (_console.State == DebugConsoleState.Stopped) await StartLogAsync(host, quiet: true);
            StatusText.Text = $"Sending {Path.GetFileName(built.OutputZip)} to {host}...";
            var res = await _bridge.InstallZipAsync(host, built.OutputZip, password, port);
            if (!res.Ok)
            {
                DeviceNote($"Sideload failed: {res.Error}");
                return;
            }
            PasswordWorked(host, password);
            DeviceNote(res.Message);
            if (res.Message.Contains("identical", StringComparison.OrdinalIgnoreCase) && CheckedPort(DeviceEcpPortBox, "remote") is { } ecpPort)
            {
                // The Roku keeps what it has and does not open it by itself.
                var launched = await _ecp.LaunchDevAsync(host, ecpPort);
                DeviceNote(launched.Ok ? "Nothing changed since the last sideload, so the channel was opened again." : $"Nothing changed since the last sideload. Opening it failed: {launched.Error}");
            }
        }
        catch (Exception ex) when (ex is InvalidOperationException or IOException or TimeoutException or OperationCanceledException)
        {
            DeviceNote($"Sideload failed: {ex.Message}");
        }
        finally
        {
            SetBusy(false, StatusText.Text);
        }
    }

    private async void DeviceDeepLinkBtn_Click(object sender, RoutedEventArgs e)
    {
        if (CheckedHost() is not { } host || CheckedPort(DeviceEcpPortBox, "remote") is not { } port) return;
        var dialog = new DeepLinkDialog(_lastLink?.ContentId, _lastLink?.MediaType, canSendWhileRunning: false, forDevice: true) { Owner = this };
        if (dialog.ShowDialog() != true) return;
        _lastLink = (dialog.ContentId, dialog.MediaType);
        var res = await _ecp.LaunchDevAsync(host, port, _lastLink);
        DeviceNote(res.Ok ? res.Message : $"Deep link failed: {res.Error}");
    }

    private async void DeviceScreenshotBtn_Click(object sender, RoutedEventArgs e)
    {
        if (_isBusy || CheckedHost() is not { } host || CheckedPort(DeviceDevPortBox, "installer") is not { } port) return;
        if (NeededPassword("take a screenshot") is not { } password) return;
        SetBusy(true, "Taking a screenshot...");
        try
        {
            var outPath = Path.Combine(_framesDir, "device-capture.jpg");
            var res = await _bridge.CaptureDeviceScreenshotAsync(host, outPath, password, port);
            if (res.Ok && File.Exists(outPath))
            {
                PasswordWorked(host, password);
                DeviceScreenshotImage.Source = await Task.Run(() => LoadBitmapNoLock(outPath));
                DeviceScreenshotHint.Visibility = Visibility.Collapsed;
                StatusText.Text = "Screenshot taken";
            }
            else
            {
                DeviceNote($"Screenshot failed: {res.Error}");
            }
        }
        catch (Exception ex) when (ex is InvalidOperationException or IOException or TimeoutException or OperationCanceledException or NotSupportedException)
        {
            DeviceNote($"Screenshot failed: {ex.Message}");
        }
        finally
        {
            SetBusy(false, StatusText.Text);
        }
    }

    private async void DevicePackageBtn_Click(object sender, RoutedEventArgs e)
    {
        if (_isBusy || CheckedHost() is not { } host || CheckedPort(DeviceDevPortBox, "installer") is not { } port) return;
        if (NeededPassword("package") is not { } password) return;
        if (SigningPasswordBox.Password.Length == 0)
        {
            DeviceNote("Enter the signing password that genkey printed on this Roku.");
            SigningPasswordBox.Focus();
            return;
        }
        var projectDir = GetProjectDir();
        if (!Directory.Exists(projectDir))
        {
            DeviceNote("Select a valid channel project folder first.");
            return;
        }
        SetBusy(true, "The Roku signs the package...");
        try
        {
            var appName = Path.GetFileName(projectDir.TrimEnd('\\', '/'));
            var outPkg = Path.Combine(projectDir, "dist", $"{appName}.pkg");
            var res = await _bridge.PackageSignedAsync(host, appName, outPkg, password, SigningPasswordBox.Password, port);
            if (res.Ok) PasswordWorked(host, password);
            DeviceNote(res.Ok ? $"{res.Message}. It holds the version that is on the Roku now." : $"Packaging failed: {res.Error}");
        }
        catch (Exception ex) when (ex is InvalidOperationException or IOException or TimeoutException or OperationCanceledException)
        {
            DeviceNote($"Packaging failed: {ex.Message}");
        }
        finally
        {
            SetBusy(false, StatusText.Text);
        }
    }

    // ---- remote

    private async void LanRemoteKey_Click(object sender, RoutedEventArgs e)
    {
        if (sender is Button { Tag: string key }) await PressOnDeviceAsync(key);
    }

    private async void LanRemoteBar_PreviewKeyDown(object sender, KeyEventArgs e)
    {
        if (Keyboard.Modifiers != ModifierKeys.None || RemoteKeyOf(e.Key) is not { } key) return;
        e.Handled = true;
        if (e.IsRepeat && _remoteLock.CurrentCount == 0) return;
        await PressOnDeviceAsync(key);
    }

    private async void LanRemoteBar_TextInput(object sender, TextCompositionEventArgs e)
    {
        if (e.Text != "*") return;
        e.Handled = true;
        await PressOnDeviceAsync("Options");
    }

    private async Task PressOnDeviceAsync(string key)
    {
        if (CheckedHost() is not { } host || CheckedPort(DeviceEcpPortBox, "remote") is not { } port) return;
        // In the order they were pressed.
        await _remoteLock.WaitAsync();
        try
        {
            var res = await _ecp.KeypressAsync(host, key, port);
            if (res.Ok) StatusText.Text = res.Message;
            else DeviceNote($"{key}: {res.Error}");
        }
        finally
        {
            _remoteLock.Release();
        }
    }

    // ---- live log and debugger

    private async void LogStartBtn_Click(object sender, RoutedEventArgs e)
    {
        if (_console.State != DebugConsoleState.Stopped)
        {
            _console.Stop();
            return;
        }
        if (CheckedHost() is { } host) await StartLogAsync(host, quiet: false);
    }

    private async Task StartLogAsync(string host, bool quiet)
    {
        if (CheckedPort(DeviceTelnetPortBox, "log") is not { } port) return;
        try
        {
            await _console.StartAsync(host, port);
        }
        catch (OperationCanceledException)
        {
            // stopped while it was connecting
        }
        catch (Exception ex) when (ex is InvalidOperationException or TimeoutException)
        {
            if (quiet) AppendDeviceLog($"» No live log: {ex.Message}");
            else DeviceNote(ex.Message);
        }
    }

    private void ShowLogState(DebugConsoleState state, string? why)
    {
        LogStateText.Text = state switch { DebugConsoleState.Connected => "Live log", DebugConsoleState.Connecting => "Connecting...", _ => "Log stopped" };
        LogStateDot.Fill = (Brush)FindResource(state switch { DebugConsoleState.Connected => "SuccessBrush", DebugConsoleState.Connecting => "WarningBrush", _ => "TextMutedBrush" });
        LogStartBtn.Content = state == DebugConsoleState.Stopped ? "Start log" : "Stop log";
        DebuggerBox.IsEnabled = DebuggerButtons.IsEnabled = state == DebugConsoleState.Connected;
        if (why is not null) DeviceNote(why);
    }

    /// <summary>A line for the log. May be called from any thread; lines are shown together a few times a second.</summary>
    private void AppendDeviceLog(string line)
    {
        lock (_logLock)
        {
            _deviceLogNew.Add(line);
            // A channel that prints in a loop: keep the newest.
            if (_deviceLogNew.Count > MaxDeviceLogLines) _deviceLogNew.RemoveRange(0, _deviceLogNew.Count - MaxDeviceLogLines);
        }
    }

    /// <summary>Something the Studio has to say, in the log and in the status bar.</summary>
    private void DeviceNote(string text)
    {
        AppendDeviceLog($"» {text}");
        StatusText.Text = text;
    }

    private bool PassesFilter(string line) => LogFilterBox.Text.Length == 0 || line.Contains(LogFilterBox.Text, StringComparison.OrdinalIgnoreCase);

    private void FlushDeviceLog()
    {
        string[] fresh;
        lock (_logLock)
        {
            if (_deviceLogNew.Count == 0) return;
            fresh = [.. _deviceLogNew];
            _deviceLogNew.Clear();
        }
        _deviceLog.AddRange(fresh);
        // Trimmed in larger steps, because every trim writes the whole box again.
        if (_deviceLog.Count > MaxDeviceLogLines + 1000)
        {
            _deviceLog.RemoveRange(0, _deviceLog.Count - MaxDeviceLogLines);
            ShowWholeLog();
            return;
        }
        var shown = fresh.Where(PassesFilter).ToList();
        if (shown.Count == 0) return;
        // Whoever has scrolled up to read is left there.
        var atEnd = DeviceConsoleBox.VerticalOffset + DeviceConsoleBox.ViewportHeight >= DeviceConsoleBox.ExtentHeight - 4;
        DeviceConsoleBox.AppendText((DeviceConsoleBox.Text.Length == 0 ? string.Empty : Environment.NewLine) + string.Join(Environment.NewLine, shown));
        if (atEnd) DeviceConsoleBox.ScrollToEnd();
    }

    private void ShowWholeLog()
    {
        DeviceConsoleBox.Text = string.Join(Environment.NewLine, _deviceLog.Where(PassesFilter));
        DeviceConsoleBox.ScrollToEnd();
    }

    private void LogFilterBox_TextChanged(object sender, TextChangedEventArgs e) => ShowWholeLog();

    private void LogClearBtn_Click(object sender, RoutedEventArgs e)
    {
        lock (_logLock) _deviceLogNew.Clear();
        _deviceLog.Clear();
        DeviceConsoleBox.Clear();
    }

    private void LogCopyBtn_Click(object sender, RoutedEventArgs e)
    {
        try
        {
            Clipboard.SetText(DeviceConsoleBox.Text);
            StatusText.Text = "Log copied";
        }
        catch (System.Runtime.InteropServices.ExternalException ex)
        {
            StatusText.Text = $"The clipboard is in use by another program ({ex.Message}). Try again.";
        }
    }

    private async void DebuggerCommand_Click(object sender, RoutedEventArgs e)
    {
        if (sender is Button { Tag: string command }) await SendToDebuggerAsync(command == "break" ? RokuDebugConsole.BreakCommand : command);
    }

    private async void DebuggerBox_PreviewKeyDown(object sender, KeyEventArgs e)
    {
        if (e.Key is Key.Up or Key.Down && _debuggerHistory.Count > 0)
        {
            e.Handled = true;
            _debuggerHistoryAt = Math.Clamp(_debuggerHistoryAt + (e.Key == Key.Up ? -1 : 1), 0, _debuggerHistory.Count);
            DebuggerBox.Text = _debuggerHistoryAt < _debuggerHistory.Count ? _debuggerHistory[_debuggerHistoryAt] : string.Empty;
            DebuggerBox.CaretIndex = DebuggerBox.Text.Length;
            return;
        }
        if (e.Key != Key.Enter) return;
        e.Handled = true;
        var command = DebuggerBox.Text.Trim();
        if (command.Length == 0) return;
        DebuggerBox.Clear();
        if (_debuggerHistory.LastOrDefault() != command) _debuggerHistory.Add(command);
        _debuggerHistoryAt = _debuggerHistory.Count;
        await SendToDebuggerAsync(command);
    }

    private async Task SendToDebuggerAsync(string command)
    {
        AppendDeviceLog($"> {(command == RokuDebugConsole.BreakCommand ? "(break)" : command)}");
        try
        {
            await _console.SendAsync(command);
        }
        catch (Exception ex) when (ex is InvalidOperationException or OperationCanceledException)
        {
            DeviceNote(ex.Message);
        }
    }
}
