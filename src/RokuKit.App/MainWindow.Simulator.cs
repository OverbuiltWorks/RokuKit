using System.Diagnostics;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using RokuKit.Core;

namespace RokuKit.App;

/// <summary>The running channel: its picture, remote, keyboard, inspector, deep links and reload on save.</summary>
public partial class MainWindow
{
    private enum StartKind
    {
        /// <summary>From the beginning, with an empty registry.</summary>
        Fresh,
        /// <summary>From the beginning, as when it is opened again on a Roku: the registry stays.</summary>
        Reopen,
        /// <summary>The same launch and the same keys again, to get back to the same screen.</summary>
        SameScreen,
    }

    private const int MaxHistory = 400;
    private const int MaxSimLogChars = 200_000;
    /// <summary>Narrower than this, the inspector takes the place of the remote.</summary>
    private const double WideWindow = 1460;

    private SimServeClient _sim = null!;
    private WriteableBitmap? _simBitmap;
    private ChannelWatcher? _watcher;
    private readonly DispatcherTimer _treeTimer = new(DispatcherPriority.Background) { Interval = TimeSpan.FromMilliseconds(250) };
    private readonly List<SimAction> _history = [];
    private readonly SemaphoreSlim _startLock = new(1, 1);
    private bool _historyFull;
    private (string ContentId, string MediaType)? _launchLink;
    private (string ContentId, string MediaType)? _lastLink;
    private bool _channelRunning;
    private bool _showingPage;
    private int _simWidth = 1920;
    private int _simHeight = 1080;
    private int _keysWaiting;
    private bool _treeStale;
    private bool _treeBusy;

    private void InitializeSimulator()
    {
        _sim = new SimServeClient(_bridge.CliScriptPath, _bridge.NodeExecutable);
        _sim.FrameReceived += f => Dispatcher.BeginInvoke(DispatcherPriority.Render, () => ApplyFrame(f));
        _sim.LogReceived += lines => Dispatcher.BeginInvoke(() =>
        {
            foreach (var l in lines) AppendSimLog(l.IsError ? $"[!] {l.Line}" : l.Line);
        });
        _sim.LayoutChanged += problems => Dispatcher.BeginInvoke(() =>
        {
            foreach (var p in problems) AppendSimLog($"[LAYOUT] {p}");
        });
        _sim.Ended += e => Dispatcher.BeginInvoke(() => OnChannelEnded(e));
        _treeTimer.Tick += async (_, _) => await RefreshTreeAsync();
        SizeChanged += (_, _) => ArrangeInspector();
        AutoReloadBox.IsChecked = _store.Settings.AutoReload;
        InspectorToggle.IsChecked = _store.Settings.ShowInspector;
        ArrangeInspector();
    }

    private void DisposeSimulator()
    {
        _treeTimer.Stop();
        _watcher?.Dispose();
        _sim.Dispose();
    }

    // ---- start and end

    private async Task StartChannelAsync(StartKind kind, string? because = null)
    {
        var projectDir = GetProjectDir();
        if (!Directory.Exists(projectDir))
        {
            StatusText.Text = "Select a valid channel project folder first.";
            return;
        }
        // One start after the other: a save during a reload must not be lost.
        await _startLock.WaitAsync();
        try
        {
            if (kind != StartKind.SameScreen) ClearHistory();
            if (_historyFull)
            {
                AppendSimLog("[INFO] Too many keys were pressed to repeat them all. The channel starts from its first screen.");
                ClearHistory();
            }
            StatusText.Text = because ?? "Starting the channel...";
            if (!_channelRunning && _simBitmap is null) ShowMessage("Starting the channel...");
            var watch = Stopwatch.StartNew();
            var reply = await _sim.StartAsync(projectDir, _simWidth, _simHeight, _launchLink, [.. _history], keepRegistry: kind != StartKind.Fresh);
            UpdateWatcher(projectDir);
            if (!reply.Ok)
            {
                AppendSimLog($"[ERROR] {reply.Error}");
                StatusText.Text = (reply.Running ? $"Not reloaded, the last good version keeps running: {reply.Error}" : $"The channel did not start: {reply.Error}").ReplaceLineEndings(" ");
                if (!reply.Running)
                {
                    _channelRunning = false;
                    ShowMessage($"The channel did not start.\n{reply.Error}");
                }
                return;
            }
            UpdateSidebarManifestSummary(projectDir);
            if (reply.Engine.Length == 0)
            {
                // Main returned without a screen. Older channels only have navigation logic; those get the simple preview.
                await RenderPreviewAsync(projectDir);
                return;
            }
            _channelRunning = true;
            _showingPage = false;
            SetStage(reply.DesignWidth, reply.DesignHeight);
            if (reply.Engine == "none") ShowMessage("The channel runs, but has not shown a screen yet.");
            else HideMessage();
            if (_simBitmap is not null) SimViewportImage.Source = _simBitmap;
            ShowTelemetry(reply);
            StatusText.Text = $"{(because is null ? "Channel started" : "Reloaded, back on the same screen")} in {watch.ElapsedMilliseconds} ms";
            _treeStale = true;
        }
        catch (Exception ex) when (ex is InvalidOperationException or IOException or TimeoutException or OperationCanceledException)
        {
            _channelRunning = false;
            AppendSimLog($"[ERROR] {ex.Message}");
            StatusText.Text = $"Simulator: {ex.Message}";
            ShowMessage(ex.Message);
        }
        finally
        {
            _startLock.Release();
        }
    }

    private void ClearHistory()
    {
        _history.Clear();
        _historyFull = false;
    }

    private void Remember(SimAction action)
    {
        if (_history.Count >= MaxHistory) _historyFull = true;
        else _history.Add(action);
    }

    private void OnChannelEnded(SimEnded e)
    {
        _channelRunning = false;
        if (e.Error is { } why)
        {
            AppendSimLog($"[ERROR] {why}");
            ShowMessage($"The channel stopped with an error. Press any remote key to start it again.\n{why}");
            StatusText.Text = $"The channel stopped: {why}";
        }
        else
        {
            AppendSimLog("[INFO] The channel closed.");
            ShowMessage("The channel closed, as it does when Back is pressed on its first screen.\nPress any remote key to open it again.");
            StatusText.Text = "The channel closed";
        }
        NodeHighlight.Visibility = Visibility.Collapsed;
    }

    private async void LaunchSimBtn_Click(object sender, RoutedEventArgs e)
    {
        NavSim.IsChecked = true;
        _launchLink = null;
        await StartChannelAsync(StartKind.Fresh);
        SimViewport.Focus();
    }

    private async void ResetSimBtn_Click(object sender, RoutedEventArgs e)
    {
        _launchLink = null;
        await StartChannelAsync(StartKind.Fresh);
        SimViewport.Focus();
    }

    private async void ResHdBtn_Click(object sender, RoutedEventArgs e) => await ChangeResolutionAsync(1280, 720);

    private async void ResFhdBtn_Click(object sender, RoutedEventArgs e) => await ChangeResolutionAsync(1920, 1080);

    private async Task ChangeResolutionAsync(int width, int height)
    {
        if (_simWidth == width) return;
        (_simWidth, _simHeight) = (width, height);
        UpdateResolutionButtonStyles();
        // A channel asks for the resolution when it starts.
        await StartChannelAsync(StartKind.SameScreen, $"Starting again at {height}p...");
    }

    // ---- picture

    private void ApplyFrame(SimFrameUpdate f)
    {
        if (_simBitmap is null || _simBitmap.PixelWidth != f.Width || _simBitmap.PixelHeight != f.Height)
        {
            _simBitmap = new WriteableBitmap(f.Width, f.Height, 96, 96, PixelFormats.Bgr32, null);
        }
        var offset = 0;
        foreach (var r in f.Rects)
        {
            _simBitmap.WritePixels(new Int32Rect(r.X, r.Y, r.Width, r.Height), f.Pixels, r.Width * 4, offset);
            offset += r.Width * r.Height * 4;
        }
        if (!_showingPage && !ReferenceEquals(SimViewportImage.Source, _simBitmap))
        {
            SimViewportImage.Source = _simBitmap;
        }
        if (_channelRunning && !_showingPage) HideMessage();
        _treeStale = true;
    }

    private void SetStage(int width, int height)
    {
        if (width <= 0 || height <= 0) return;
        (SimStage.Width, SimStage.Height) = (width, height);
        NodeHighlight.StrokeThickness = Math.Max(2, width / 480.0);
    }

    /// <summary>Shows a finished page, such as a contact sheet, in place of the running channel.</summary>
    private void ShowPage(BitmapSource page)
    {
        _showingPage = true;
        SetStage(page.PixelWidth, page.PixelHeight);
        NodeHighlight.Visibility = Visibility.Collapsed;
        SimViewportImage.Source = page;
        HideMessage();
    }

    private void LeavePage()
    {
        if (!_showingPage) return;
        _showingPage = false;
        SimViewportImage.Source = _simBitmap;
        _treeStale = true;
    }

    private void ShowMessage(string text)
    {
        SimPlaceholderText.Text = text;
        SimMessage.Visibility = Visibility.Visible;
    }

    private void HideMessage() => SimMessage.Visibility = Visibility.Collapsed;

    private void ShowTelemetry(SimReply reply)
    {
        var focus = reply.Focus.Length > 0 ? $"  |  Focus: {reply.Focus}" : string.Empty;
        SimTelemetryText.Text = $"{_simWidth}x{_simHeight}  |  {(reply.Scene.Length > 0 ? reply.Scene : reply.Engine)}{focus}";
    }

    // ---- remote and keyboard

    private async void RemoteKey_Click(object sender, RoutedEventArgs e)
    {
        if (sender is not Button { Tag: string key }) return;
        // The keyboard goes on where the mouse was.
        SimViewport.Focus();
        await PressAsync(key);
    }

    private async Task PressAsync(string key)
    {
        if (!RemoteKeyValidator.TryNormalizeSimulatorAction(key, out var action)) return;
        var cameFromPage = _showingPage;
        LeavePage();
        if (action == "home" || !_channelRunning)
        {
            // It is opening already: more keys do not open it once more.
            if (_startLock.CurrentCount == 0) return;
            _launchLink = null;
            await StartChannelAsync(StartKind.Reopen);
            return;
        }
        Remember(new SimAction(action));
        _keysWaiting++;
        try
        {
            var watch = Stopwatch.StartNew();
            var reply = await _sim.KeyAsync(action);
            if (!reply.Ok)
            {
                AppendSimLog($"[{action}] {reply.Error}");
                return;
            }
            var ms = watch.Elapsed.TotalMilliseconds;
            AppendSimLog($"[{action}] {ms:0} ms{(reply.Focus.Length > 0 ? $"  focus {reply.Focus}" : string.Empty)}");
            StatusText.Text = $"{action}: {ms:0} ms";
            if (cameFromPage) SetStage(reply.DesignWidth, reply.DesignHeight);
            if (reply.Engine.Length > 0) ShowTelemetry(reply);
            _treeStale = true;
        }
        catch (Exception ex) when (ex is InvalidOperationException or TimeoutException or OperationCanceledException)
        {
            AppendSimLog($"[ERROR] {ex.Message}");
            StatusText.Text = ex.Message;
        }
        finally
        {
            _keysWaiting--;
        }
    }

    private static string? RemoteKeyOf(Key key) => key switch
    {
        Key.Up => "Up",
        Key.Down => "Down",
        Key.Left => "Left",
        Key.Right => "Right",
        Key.Enter => "Select",
        Key.Back or Key.Escape => "Back",
        Key.Home => "Home",
        Key.Space or Key.MediaPlayPause => "Play",
        Key.Multiply => "Options",
        Key.I => "Info",
        Key.MediaPreviousTrack => "Rev",
        Key.MediaNextTrack => "Fwd",
        _ => null,
    };

    private void SimViewport_MouseLeftButtonDown(object sender, MouseButtonEventArgs e)
    {
        SimViewport.Focus();
        e.Handled = true;
    }

    private async void SimViewport_PreviewKeyDown(object sender, KeyEventArgs e)
    {
        if (Keyboard.Modifiers != ModifierKeys.None || RemoteKeyOf(e.Key) is not { } key) return;
        e.Handled = true;
        // A key that is held down repeats faster than some scenes draw.
        if (e.IsRepeat && _keysWaiting > 0) return;
        await PressAsync(key);
    }

    /// <summary>The star is on a different key on every keyboard layout, so it is taken as text.</summary>
    private async void SimViewport_TextInput(object sender, TextCompositionEventArgs e)
    {
        if (e.Text != "*") return;
        e.Handled = true;
        await PressAsync("Options");
    }

    // ---- deep link

    private async void DeepLinkSimBtn_Click(object sender, RoutedEventArgs e)
    {
        var dialog = new DeepLinkDialog(_lastLink?.ContentId, _lastLink?.MediaType, _channelRunning, forDevice: false) { Owner = this };
        if (dialog.ShowDialog() != true) return;
        var link = (dialog.ContentId, dialog.MediaType);
        _lastLink = link;
        LeavePage();
        if (!dialog.SendWhileRunning || !_channelRunning)
        {
            _launchLink = link;
            AppendSimLog($"[deep link] opening with contentId={link.ContentId}, mediaType={link.MediaType}");
            await StartChannelAsync(StartKind.Reopen);
        }
        else
        {
            AppendSimLog($"[deep link] sending contentId={link.ContentId}, mediaType={link.MediaType} to the running channel");
            Remember(SimAction.DeepLink(link.ContentId, link.MediaType));
            try
            {
                var reply = await _sim.DeepLinkAsync(link.ContentId, link.MediaType);
                StatusText.Text = reply.Ok ? "Deep link sent to the running channel" : $"Deep link failed: {reply.Error}";
                if (reply.Ok && reply.Engine.Length > 0) ShowTelemetry(reply);
            }
            catch (Exception ex) when (ex is InvalidOperationException or TimeoutException or OperationCanceledException)
            {
                StatusText.Text = ex.Message;
            }
        }
        SimViewport.Focus();
    }

    // ---- reload on save

    private void AutoReloadBox_Changed(object sender, RoutedEventArgs e)
    {
        if (!IsLoaded) return;
        _store.Settings.AutoReload = AutoReloadBox.IsChecked == true;
        SaveSettings();
        UpdateWatcher(GetProjectDir());
        StatusText.Text = _watcher is null ? "Auto-reload is off" : "Auto-reload is on: save a file of the channel to see it here";
    }

    private string? _watchedDir;

    private void UpdateWatcher(string projectDir)
    {
        var wanted = AutoReloadBox.IsChecked == true && Directory.Exists(projectDir) ? projectDir : null;
        if (string.Equals(wanted, _watchedDir, StringComparison.OrdinalIgnoreCase)) return;
        _watcher?.Dispose();
        _watcher = null;
        _watchedDir = null;
        if (wanted is null) return;
        try
        {
            _watcher = new ChannelWatcher(wanted);
            _watchedDir = wanted;
        }
        catch (Exception ex) when (ex is IOException or ArgumentException or UnauthorizedAccessException)
        {
            AppendSimLog($"[ERROR] Auto-reload cannot watch this folder: {ex.Message}");
            return;
        }
        _watcher.Changed += files => Dispatcher.BeginInvoke(async () =>
        {
            if (AutoReloadBox.IsChecked != true) return;
            var what = files.Count == 1 ? files[0] : $"{files.Count} files";
            AppendSimLog($"[reload] {what} changed");
            LeavePage();
            await StartChannelAsync(StartKind.SameScreen, $"{what} changed, reloading...");
        });
    }

    // ---- inspector

    private void InspectorToggle_Changed(object sender, RoutedEventArgs e)
    {
        if (!IsLoaded) return;
        _store.Settings.ShowInspector = InspectorToggle.IsChecked == true;
        SaveSettings();
        ArrangeInspector();
    }

    private void ArrangeInspector()
    {
        var open = InspectorToggle.IsChecked == true;
        var wide = ActualWidth >= WideWindow;
        InspectorPanel.Visibility = open ? Visibility.Visible : Visibility.Collapsed;
        InspectorPanel.Margin = new Thickness(0, 0, wide ? 14 : 0, 0);
        RemotePanel.Visibility = open && !wide ? Visibility.Collapsed : Visibility.Visible;
        if (open)
        {
            _treeStale = true;
            _treeTimer.Start();
        }
        else
        {
            _treeTimer.Stop();
            NodeHighlight.Visibility = Visibility.Collapsed;
        }
    }

    private async Task RefreshTreeAsync()
    {
        if (!_treeStale || _treeBusy || !_channelRunning || _showingPage || NavSim.IsChecked != true) return;
        _treeBusy = true;
        _treeStale = false;
        try
        {
            var reply = await _sim.TreeAsync();
            if (!reply.Ok) return;
            SetStage(reply.DesignWidth, reply.DesignHeight);
            InspectorFocusText.Text = $"Focus: {(reply.Focus.Length > 0 ? reply.Focus : "nothing")}";
            if (reply.Tree is not { } root)
            {
                SceneTree.ItemsSource = null;
                InspectorDetails.Text = reply.Engine == "screen" ? "This channel draws with roScreen and has no SceneGraph tree." : "There is no scene yet.";
                return;
            }
            if (SceneTree.ItemsSource is SceneTreeItem[] { Length: 1 } old && SceneTreeItem.SameNode(old[0].Node, root)) old[0].Update(root);
            else SceneTree.ItemsSource = new[] { new SceneTreeItem(root, null, 0) };
            ShowSelectedNode();
        }
        catch (Exception ex) when (ex is InvalidOperationException or TimeoutException or OperationCanceledException)
        {
            InspectorDetails.Text = ex.Message;
        }
        finally
        {
            _treeBusy = false;
        }
    }

    private void SceneTree_SelectedItemChanged(object sender, RoutedPropertyChangedEventArgs<object> e) => ShowSelectedNode();

    private void ShowSelectedNode()
    {
        if (SceneTree.SelectedItem is not SceneTreeItem item)
        {
            NodeHighlight.Visibility = Visibility.Collapsed;
            return;
        }
        InspectorDetails.Text = item.Describe();
        if (item.Node.Bounds is { Width: > 0, Height: > 0 } b && item.IsShown && !_showingPage && InspectorToggle.IsChecked == true)
        {
            Canvas.SetLeft(NodeHighlight, b.X);
            Canvas.SetTop(NodeHighlight, b.Y);
            (NodeHighlight.Width, NodeHighlight.Height) = (b.Width, b.Height);
            NodeHighlight.Visibility = Visibility.Visible;
        }
        else
        {
            NodeHighlight.Visibility = Visibility.Collapsed;
        }
    }

    private void GoToFocusBtn_Click(object sender, RoutedEventArgs e)
    {
        if (SceneTree.ItemsSource is SceneTreeItem[] { Length: 1 } roots && roots[0].FindFocused() is { } item) item.Reveal();
        else StatusText.Text = "No node has the focus";
    }

    // ---- pages made by the command line runtime

    private async void ContactSheetBtn_Click(object sender, RoutedEventArgs e)
    {
        await RunIntoViewportAsync("Rendering contact sheet...", async projectDir =>
        {
            var left = _history.Count - RuntimeCliBridge.MaxContactSheetKeys;
            var res = await _bridge.RunSimulationAsync(projectDir, [.. _history], _framesDir, 1920, 1080, contactSheet: true, deepLink: _launchLink);
            var lines = res.Problems.Concat(res.Layout).Select(p => $"[WARN] {p}");
            if (left > 0) lines = lines.Append($"[WARN] A contact sheet holds the first {RuntimeCliBridge.MaxContactSheetKeys} keys; {left} later ones are not on it.");
            return (res.Ok, res.ContactSheets, lines, $"Contact sheet: {FormatCount(res.Screenshots.Count, "screen", "screens")} ({res.DurationMs} ms)", res.Error);
        });
    }

    private async void PartyTestBtn_Click(object sender, RoutedEventArgs e)
    {
        await RunIntoViewportAsync("Running party test with virtual phones...", async projectDir =>
        {
            var script = RuntimeCliBridge.FindPartyScript(projectDir);
            if (script is null)
            {
                return (false, new List<string>(), Array.Empty<string>(), string.Empty, "No tests/party.json found in this channel. See docs/PARTY-PROTOCOL.md or samples/party-channel.");
            }
            var res = await _bridge.RunPartyTestAsync(projectDir, script, Path.Combine(_framesDir, "party"));
            var lines = res.Steps.Select(s => $"#{s.Index + 1} [{(s.Ok ? "OK" : "FAIL")}] {s.Action}: {s.Detail}").Concat(res.Problems.Concat(res.Layout).Select(p => $"[WARN] {p}"));
            return (res.Ok, res.Sheets, lines, $"Party test passed: {FormatCount(res.Steps.Count, "step", "steps")}, room {res.Code} ({res.DurationMs} ms)", res.Error);
        });
    }

    private async Task RenderPreviewAsync(string projectDir)
    {
        var res = await _bridge.RunSimulationAsync(projectDir, [.. _history], _framesDir, _simWidth, _simHeight, deepLink: _launchLink);
        if (!res.Ok || res.Screenshots.Count == 0 || !File.Exists(res.Screenshots[^1]))
        {
            StatusText.Text = $"The channel shows no screen: {res.Error ?? "Main returned"}";
            return;
        }
        var frame = res.Screenshots[^1];
        ShowPage(await Task.Run(() => LoadBitmapNoLock(frame)));
        SimTelemetryText.Text = $"{_simWidth}x{_simHeight}  |  Preview of the navigation logic only: Main returns without showing a screen";
        StatusText.Text = "Main returned without showing a screen. This is a still preview of createNavigationState.";
    }

    private void AppendSimLog(string line) => AppendLine(SimLogBox, line, MaxSimLogChars);

    private static void AppendLine(TextBox box, string line, int maxChars)
    {
        if (box.Text.Length > maxChars)
        {
            var text = box.Text;
            box.Text = text[(text.IndexOf('\n', text.Length / 2) + 1)..];
        }
        box.AppendText(box.Text.Length == 0 ? line : Environment.NewLine + line);
        box.ScrollToEnd();
    }
}
