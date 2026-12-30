using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Navigation;
using Microsoft.Win32;
using RokuKit.App.Services;
using RokuKit.Core;

namespace RokuKit.App;

public sealed record CertRuleRow(
    string Id,
    string Name,
    string Message,
    string Location,
    string StatusLabel,
    Brush StatusForeground,
    Brush StatusBackground);

public sealed record UnitTestRow(
    string Name,
    string File,
    string Detail,
    string Metrics,
    string StatusLabel,
    Brush StatusForeground,
    Brush StatusBackground);

public partial class MainWindow : Window
{
    private readonly RuntimeCliBridge _bridge = new();
    private readonly List<string> _simKeyHistory = [];
    private readonly ObservableCollection<CertRuleRow> _certRows = [];
    private readonly ObservableCollection<UnitTestRow> _testRows = [];
    private readonly string? _initialTab;
    private readonly string _workspaceRoot;
    // Per-instance scratch folder so two Studio windows never overwrite each other's frames/captures
    private readonly string _framesDir = Path.Combine(Path.GetTempPath(), "RokuKitStudio", $"{Environment.ProcessId}-{Guid.NewGuid():N}");
    private const int MaxSimKeyHistory = 200;
    private const string DefaultWebsiteUrl = "https://overbuiltworks.com";
    private readonly string _publisherWebsiteUrl;
    private string? _lastBuiltProjectDir;

    private int _simWidth = 1920;
    private int _simHeight = 1080;
    private (string ContentId, string MediaType)? _simDeepLink;
    private string? _lastBuiltZip;
    private bool _isBusy;

    public MainWindow(string? initialTab = null)
    {
        _initialTab = initialTab;
        InitializeComponent();
        ClampWindowToWorkArea();

        CertChecksList.ItemsSource = _certRows;
        TestsList.ItemsSource = _testRows;

        var defaultSample = RuntimeCliBridge.ResolveDefaultSampleChannel();
        _workspaceRoot = TrimTrailingSeparator(
            defaultSample is not null
                ? Path.GetFullPath(Path.Combine(defaultSample, "..", ".."))
                : AppContext.BaseDirectory);

        if (!string.IsNullOrWhiteSpace(defaultSample))
        {
            ProjectPathBox.Text = FormatDisplayPath(defaultSample);
            UpdateSidebarManifestSummary(defaultSample);
        }

        if (!RuntimeCliBridge.IsNodeAvailable(_bridge.NodeExecutable))
        {
            RuntimePathText.Text = "Node.js missing — install Node.js 20+ and add 'node' to PATH";
        }
        else if (!File.Exists(_bridge.CliScriptPath))
        {
            RuntimePathText.Text = "CLI missing — run npm run build in runtime/";
        }
        else
        {
            RuntimePathText.Text = $"CLI: {Path.GetFileName(_bridge.CliScriptPath)}";
        }

        PopulateMcpPanel();
        UpdateResolutionButtonStyles();

        _publisherWebsiteUrl = ResolvePublisherWebsiteUrl(_workspaceRoot);
        PublisherLink.NavigateUri = new Uri(_publisherWebsiteUrl);
        PublisherLink.ToolTip = _publisherWebsiteUrl;

        SourceInitialized += (_, _) => DwmTitleBar.ApplyObsidianDark(this);
        Loaded += MainWindow_Loaded;
        Closed += (_, _) =>
        {
            DevicePasswordBox.Clear();
            SigningPasswordBox.Clear();
            // Kill any in-flight CLI process tree and remove this instance's scratch files
            _bridge.Dispose();
            try
            {
                if (Directory.Exists(_framesDir))
                {
                    Directory.Delete(_framesDir, recursive: true);
                }
            }
            catch
            {
                // best effort temp cleanup
            }
        };
    }

    private static string FormatCount(int count, string singular, string plural)
        => $"{count} {(count == 1 ? singular : plural)}";

    private void ClampWindowToWorkArea()
    {
        var workArea = SystemParameters.WorkArea;
        if (workArea.Width <= 0 || workArea.Height <= 0)
        {
            return;
        }

        var maxWidth = Math.Max(640, workArea.Width - 24);
        var maxHeight = Math.Max(480, workArea.Height - 24);
        if (MinWidth > maxWidth) MinWidth = maxWidth;
        if (MinHeight > maxHeight) MinHeight = maxHeight;
        if (Width > maxWidth) Width = maxWidth;
        if (Height > maxHeight) Height = maxHeight;
    }

    internal void ReportUnhandledError(Exception ex)
    {
        try
        {
            StatusText.Text = $"Unexpected error: {ex.Message}";
            AppendSimLog($"[ERROR] {ex.GetType().Name}: {ex.Message}");
            SetBusy(false, StatusText.Text);
        }
        catch
        {
            // UI not available (window closing); nothing else to do
        }
    }

    private async void MainWindow_Loaded(object sender, RoutedEventArgs e)
    {
        SelectInitialTab();

        var projectDir = GetProjectDir();
        if (!string.IsNullOrWhiteSpace(projectDir) && Directory.Exists(projectDir))
        {
            await RefreshSimulationAsync();
            if (string.Equals(_initialTab, "cert", StringComparison.OrdinalIgnoreCase))
            {
                await RunCertCheckAsync();
            }
            else if (string.Equals(_initialTab, "tests", StringComparison.OrdinalIgnoreCase))
            {
                await RunUnitTestsAsync();
            }
        }
    }

    private void SelectInitialTab()
    {
        switch ((_initialTab ?? string.Empty).Trim().ToLowerInvariant())
        {
            case "cert":
                NavCert.IsChecked = true;
                break;
            case "tests":
                NavTests.IsChecked = true;
                break;
            case "device":
            case "lan":
                NavDevice.IsChecked = true;
                break;
            case "mcp":
                NavMcp.IsChecked = true;
                break;
            default:
                NavSim.IsChecked = true;
                break;
        }
    }

    private void Nav_Checked(object sender, RoutedEventArgs e)
    {
        if (SimPanel is null || CertPanel is null || TestsPanel is null || DevicePanel is null || McpPanel is null)
        {
            return;
        }

        SimPanel.Visibility = NavSim.IsChecked == true ? Visibility.Visible : Visibility.Collapsed;
        CertPanel.Visibility = NavCert.IsChecked == true ? Visibility.Visible : Visibility.Collapsed;
        TestsPanel.Visibility = NavTests.IsChecked == true ? Visibility.Visible : Visibility.Collapsed;
        DevicePanel.Visibility = NavDevice.IsChecked == true ? Visibility.Visible : Visibility.Collapsed;
        McpPanel.Visibility = NavMcp.IsChecked == true ? Visibility.Visible : Visibility.Collapsed;
        if (NavMcp.IsChecked == true)
        {
            RefreshMcpConfigText();
        }
    }

    private static string TrimTrailingSeparator(string dir)
    {
        var full = Path.GetFullPath(dir);
        var root = Path.GetPathRoot(full);
        return string.Equals(full, root, StringComparison.OrdinalIgnoreCase)
            ? full
            : full.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
    }

    private string BuildMcpAllowedRoots()
    {
        var current = GetProjectDir();
        return !string.IsNullOrWhiteSpace(current) && Directory.Exists(current)
            ? McpFraming.CombineAllowedRoots(_workspaceRoot, current)
            : McpFraming.CombineAllowedRoots(_workspaceRoot);
    }

    private void RefreshMcpConfigText()
    {
        McpConfigBox.Text = McpFraming.BuildClientConfigJson(_bridge.CliScriptPath, "node", BuildMcpAllowedRoots());
    }

    private void PopulateMcpPanel()
    {
        RefreshMcpConfigText();
        var toolSpecs = new (string Name, string Desc)[]
        {
            ("build_channel", "Compiles BrighterScript/SceneGraph sources and packages a clean Roku .zip."),
            ("cert_check", "Runs bsc, bslint, manifest/PNG header dimension checks, deep links, and privacy scan."),
            ("run_tests", "Executes BrightScript unit tests offline inside the embedded interpreter."),
            ("run_channel_script", "Runs deterministic D-pad remote scripts and captures PNG viewport frames."),
            ("party_test", "Runs a channel's tests/party.json script with virtual companion phones over a local relay and captures TV frames."),
            ("device_info", "Queries LAN Roku ECP device-info while redacting serial numbers and private IDs."),
            ("device_install", "Sideloads a compiled channel .zip onto a Developer-Mode Roku via HTTP Digest Auth."),
            ("device_keypress", "Sends validated Roku ECP remote keypresses over LAN."),
            ("device_logs", "Captures bounded, serial-redacted debug logs from Telnet port 8085."),
        };

        McpToolsHeading.Text = $"EXPOSED MCP TOOLS ({toolSpecs.Length})";
        McpToolsGrid.Children.Clear();
        foreach (var (name, desc) in toolSpecs)
        {
            var card = new Border
            {
                Background = (Brush)FindResource("CardElevatedBrush"),
                BorderBrush = (Brush)FindResource("BorderBrush"),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(8),
                Padding = new Thickness(12, 10, 12, 10),
                Margin = new Thickness(0, 0, 10, 10),
            };
            var stack = new StackPanel();
            stack.Children.Add(new TextBlock
            {
                Text = name,
                FontFamily = new FontFamily("Consolas"),
                FontSize = 12.5,
                FontWeight = FontWeights.SemiBold,
                Foreground = (Brush)FindResource("AccentBrush"),
            });
            stack.Children.Add(new TextBlock
            {
                Text = desc,
                FontSize = 12,
                Foreground = (Brush)FindResource("TextSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
                Margin = new Thickness(0, 4, 0, 0),
            });
            card.Child = stack;
            McpToolsGrid.Children.Add(card);
        }
    }

    private void UpdateSidebarManifestSummary(string projectDir)
    {
        try
        {
            var manifestPath = Path.Combine(projectDir, "manifest");
            if (File.Exists(manifestPath))
            {
                var m = ManifestParser.ParseFile(manifestPath);
                SidebarChannelInfo.Text = $"{m.Title} v{m.MajorVersion}.{m.MinorVersion}.{m.BuildVersion}";
                return;
            }
        }
        catch
        {
            // ignore preview parse errors
        }
        SidebarChannelInfo.Text = Path.GetFileName(projectDir.TrimEnd('\\', '/'));
    }

    private void SetBusy(bool busy, string status)
    {
        _isBusy = busy;
        StatusText.Text = status;
        BuildZipBtn.IsEnabled = !busy;
        CertCheckBtn.IsEnabled = !busy;
        RunTestsBtn.IsEnabled = !busy;
        LaunchSimBtn.IsEnabled = !busy;
    }

    private string FormatDisplayPath(string fullPath)
    {
        try
        {
            var rel = Path.GetRelativePath(_workspaceRoot, fullPath);
            if (!rel.StartsWith("..", StringComparison.Ordinal) && !Path.IsPathRooted(rel))
            {
                return rel;
            }
        }
        catch
        {
            // fall back to full path
        }
        return fullPath;
    }

    private string GetProjectDir()
    {
        var raw = ProjectPathBox.Text.Trim();
        if (string.IsNullOrWhiteSpace(raw))
        {
            return string.Empty;
        }
        if (Path.IsPathRooted(raw))
        {
            return raw;
        }
        return Path.GetFullPath(Path.Combine(_workspaceRoot, raw));
    }

    private void BrowseProjectBtn_Click(object sender, RoutedEventArgs e)
    {
        var dialog = new OpenFolderDialog
        {
            Title = "Select Roku Channel Project Directory",
            Multiselect = false,
        };
        var current = GetProjectDir();
        if (Directory.Exists(current))
        {
            dialog.InitialDirectory = current;
        }
        if (dialog.ShowDialog(this) == true)
        {
            ProjectPathBox.Text = FormatDisplayPath(dialog.FolderName);
            _simKeyHistory.Clear();
            _simDeepLink = null;
            _lastBuiltZip = null;
            _lastBuiltProjectDir = null;
            _certRows.Clear();
            _testRows.Clear();
            CertEmptyState.Visibility = Visibility.Visible;
            TestsEmptyState.Visibility = Visibility.Visible;
            UpdateSidebarManifestSummary(dialog.FolderName);
            RefreshMcpConfigText();
            StatusText.Text = $"Selected channel: {Path.GetFileName(dialog.FolderName)}";
        }
    }

    private async void BuildZipBtn_Click(object sender, RoutedEventArgs e)
    {
        if (_isBusy) return;
        var projectDir = GetProjectDir();
        if (!Directory.Exists(projectDir))
        {
            StatusText.Text = "Select a valid channel project folder first.";
            return;
        }

        SetBusy(true, "Compiling BrighterScript and packaging channel .zip...");
        try
        {
            var outZip = Path.Combine(projectDir, "dist", $"{Path.GetFileName(projectDir)}.zip");
            var res = await _bridge.BuildChannelAsync(projectDir, outZip);
            if (res.Ok)
            {
                _lastBuiltZip = res.OutputZip;
                _lastBuiltProjectDir = projectDir;
                var kb = res.SizeBytes / 1024.0;
                StatusText.Text = $"Built {Path.GetFileName(res.OutputZip)} ({FormatCount(res.FileCount, "file", "files")}, {kb:F1} KB) in {res.DurationMs} ms";
                AppendSimLog($"[BUILD] Packed {FormatCount(res.FileCount, "file", "files")} ({kb:F1} KB) -> {res.OutputZip}");
            }
            else
            {
                StatusText.Text = $"Build failed: {res.Error}";
                AppendSimLog($"[BUILD FAIL] {res.Error}");
            }
        }
        catch (Exception ex)
        {
            StatusText.Text = $"Build error: {ex.Message}";
        }
        finally
        {
            SetBusy(false, StatusText.Text);
        }
    }

    private async void CertCheckBtn_Click(object sender, RoutedEventArgs e)
    {
        NavCert.IsChecked = true;
        await RunCertCheckAsync();
    }

    private async Task RunCertCheckAsync()
    {
        if (_isBusy) return;
        var projectDir = GetProjectDir();
        if (!Directory.Exists(projectDir))
        {
            StatusText.Text = "Select a valid channel project folder first.";
            return;
        }

        SetBusy(true, "Running Roku Certification & bslint audit...");
        try
        {
            var res = await _bridge.CertCheckAsync(projectDir);
            CertPassCount.Text = res.Summary.Passed.ToString();
            CertWarnCount.Text = res.Summary.Warnings.ToString();
            CertErrorCount.Text = res.Summary.Errors.ToString();
            CertZipSizeText.Text = $"{res.EstimatedZipBytes / 1024.0:F1} KB";

            var passFg = (Brush)FindResource("SuccessBrush");
            var passBg = (Brush)FindResource("SuccessSoftBrush");
            var warnFg = (Brush)FindResource("WarningBrush");
            var warnBg = (Brush)FindResource("WarningSoftBrush");
            var failFg = (Brush)FindResource("DangerBrush");
            var failBg = (Brush)FindResource("DangerSoftBrush");

            _certRows.Clear();
            foreach (var c in res.Checks)
            {
                var (label, fg, bg) = c.Status.ToLowerInvariant() switch
                {
                    "pass" => ("PASS", passFg, passBg),
                    "warn" => ("WARN", warnFg, warnBg),
                    _ => ("FAIL", failFg, failBg),
                };
                _certRows.Add(new CertRuleRow(c.Id, c.Name, c.Message, c.LocationText, label, fg, bg));
            }

            CertEmptyState.Visibility = _certRows.Count == 0 ? Visibility.Visible : Visibility.Collapsed;

            StatusText.Text = res.Ok
                ? $"Certification audit passed ({res.Summary.Passed}/{res.Summary.TotalChecks} checks, 0 errors)"
                : $"Certification audit found {FormatCount(res.Summary.Errors, "error", "errors")} and {FormatCount(res.Summary.Warnings, "warning", "warnings")}";
        }
        catch (Exception ex)
        {
            StatusText.Text = $"Certification check failed: {ex.Message}";
        }
        finally
        {
            SetBusy(false, StatusText.Text);
        }
    }

    private async void RunTestsBtn_Click(object sender, RoutedEventArgs e)
    {
        NavTests.IsChecked = true;
        await RunUnitTestsAsync();
    }

    private async Task RunUnitTestsAsync()
    {
        if (_isBusy) return;
        var projectDir = GetProjectDir();
        if (!Directory.Exists(projectDir))
        {
            StatusText.Text = "Select a valid channel project folder first.";
            return;
        }

        SetBusy(true, "Running local BrightScript unit tests...");
        try
        {
            var res = await _bridge.RunTestsAsync(projectDir);
            TestsTotalCount.Text = res.Summary.Total.ToString();
            TestsPassedCount.Text = res.Summary.Passed.ToString();
            TestsFailedCount.Text = res.Summary.Failed.ToString();
            TestsAssertionsCount.Text = res.Summary.Assertions.ToString();

            var passFg = (Brush)FindResource("SuccessBrush");
            var passBg = (Brush)FindResource("SuccessSoftBrush");
            var failFg = (Brush)FindResource("DangerBrush");
            var failBg = (Brush)FindResource("DangerSoftBrush");

            _testRows.Clear();
            foreach (var t in res.Tests)
            {
                var detail = string.IsNullOrWhiteSpace(t.Error)
                    ? "All BrightScript assertions succeeded."
                    : t.Error;
                var metrics = $"{t.Assertions} asserts  |  {t.DurationMs} ms";
                _testRows.Add(new UnitTestRow(
                    t.Name,
                    t.File,
                    detail,
                    metrics,
                    t.Passed ? "PASS" : "FAIL",
                    t.Passed ? passFg : failFg,
                    t.Passed ? passBg : failBg));
            }

            TestsEmptyState.Visibility = _testRows.Count == 0 ? Visibility.Visible : Visibility.Collapsed;

            var outputLines = new List<string>
            {
                $"Completed {res.Summary.Passed}/{res.Summary.Total} tests ({FormatCount(res.Summary.Assertions, "assertion", "assertions")}) in {res.DurationMs} ms.",
            };
            outputLines.AddRange(res.Stdout);
            outputLines.AddRange(res.Stderr);
            if (!string.IsNullOrWhiteSpace(res.Error))
            {
                outputLines.Add($"Error: {res.Error}");
            }
            TestsOutputBox.Text = string.Join(Environment.NewLine, outputLines);

            StatusText.Text = res.Ok
                ? $"Unit tests passed: {res.Summary.Passed}/{res.Summary.Total} ({res.Summary.Assertions} assertions)"
                : $"Unit tests failed: {res.Summary.Failed}/{res.Summary.Total} failing";
        }
        catch (Exception ex)
        {
            StatusText.Text = $"Unit test run failed: {ex.Message}";
        }
        finally
        {
            SetBusy(false, StatusText.Text);
        }
    }

    private async void LaunchSimBtn_Click(object sender, RoutedEventArgs e)
    {
        NavSim.IsChecked = true;
        await RefreshSimulationAsync();
    }

    private async void ResetSimBtn_Click(object sender, RoutedEventArgs e)
    {
        if (_isBusy) return;
        _simKeyHistory.Clear();
        _simDeepLink = null;
        await RefreshSimulationAsync();
    }

    private async void DeepLinkSimBtn_Click(object sender, RoutedEventArgs e)
    {
        if (_isBusy) return;
        _simKeyHistory.Clear();
        _simDeepLink = ("demo-003", "episode");
        await RefreshSimulationAsync();
    }

    private void UpdateResolutionButtonStyles()
    {
        var accent = (Brush)FindResource("AccentBrush");
        var accentSoft = (Brush)FindResource("AccentSoftBrush");
        var border = (Brush)FindResource("BorderBrush");
        var elevated = (Brush)FindResource("CardElevatedBrush");
        var primaryText = (Brush)FindResource("TextPrimaryBrush");

        var isHd = _simWidth == 1280;
        ResHdBtn.BorderBrush = isHd ? accent : border;
        ResHdBtn.Background = isHd ? accentSoft : elevated;
        ResHdBtn.Foreground = isHd ? accent : primaryText;

        ResFhdBtn.BorderBrush = !isHd ? accent : border;
        ResFhdBtn.Background = !isHd ? accentSoft : elevated;
        ResFhdBtn.Foreground = !isHd ? accent : primaryText;
    }

    private async void ResHdBtn_Click(object sender, RoutedEventArgs e)
    {
        if (_isBusy) return;
        _simWidth = 1280;
        _simHeight = 720;
        UpdateResolutionButtonStyles();
        await RefreshSimulationAsync();
    }

    private async void ResFhdBtn_Click(object sender, RoutedEventArgs e)
    {
        if (_isBusy) return;
        _simWidth = 1920;
        _simHeight = 1080;
        UpdateResolutionButtonStyles();
        await RefreshSimulationAsync();
    }

    private async void RemoteKey_Click(object sender, RoutedEventArgs e)
    {
        if (_isBusy || sender is not Button btn || btn.Tag is not string key) return;
        if (string.Equals(key, "Home", StringComparison.OrdinalIgnoreCase))
        {
            _simKeyHistory.Clear();
            _simDeepLink = null;
        }
        else
        {
            _simKeyHistory.Add(key);
            if (_simKeyHistory.Count > MaxSimKeyHistory)
            {
                _simKeyHistory.RemoveRange(0, _simKeyHistory.Count - MaxSimKeyHistory);
            }
        }
        await RefreshSimulationAsync();
    }

    private async Task RefreshSimulationAsync()
    {
        if (_isBusy) return;
        var projectDir = GetProjectDir();
        if (!Directory.Exists(projectDir))
        {
            StatusText.Text = "Select a valid channel project folder first.";
            return;
        }

        SetBusy(true, $"Rendering {_simWidth}x{_simHeight} SceneGraph frame...");
        try
        {
            var outDir = _framesDir;
            var res = await _bridge.RunSimulationAsync(projectDir, _simKeyHistory, outDir, _simWidth, _simHeight, deepLink: _simDeepLink);
            if (res.Ok && res.Screenshots.Count > 0 && File.Exists(res.Screenshots[^1]))
            {
                var framePath = res.Screenshots[^1];
                SimViewportImage.Source = await Task.Run(() => LoadBitmapNoLock(framePath));
                SimPlaceholderText.Visibility = Visibility.Collapsed;
                SimTelemetryText.Text = $"{res.ChannelTitle}  |  {res.Width}x{res.Height}  |  View: {res.FinalState.ActiveView}  |  Status: {res.FinalState.StatusBanner}";
                UpdateSidebarManifestSummary(projectDir);

                var lines = res.Steps.Select(s => $"#{s.Index + 1} [{s.Action}] {s.Detail}");
                SimLogBox.Text = string.Join(Environment.NewLine, lines);
                foreach (var problem in res.Problems.Concat(res.Layout))
                {
                    AppendSimLog($"[WARN] {problem}");
                }
                StatusText.Text = $"Simulator ready ({res.Width}x{res.Height}, {res.DurationMs} ms)";
            }
            else
            {
                StatusText.Text = $"Simulation failed: {res.Error ?? "no frame rendered"}";
                AppendSimLog($"[SIM ERROR] {res.Error}");
            }
        }
        catch (Exception ex)
        {
            StatusText.Text = $"Simulation error: {ex.Message}";
            AppendSimLog($"[SIM ERROR] {ex.Message}");
        }
        finally
        {
            SetBusy(false, StatusText.Text);
        }
    }

    private async void ContactSheetBtn_Click(object sender, RoutedEventArgs e)
    {
        await RunIntoViewportAsync("Rendering contact sheet...", async projectDir =>
        {
            var res = await _bridge.RunSimulationAsync(projectDir, _simKeyHistory, _framesDir, 1920, 1080, contactSheet: true, deepLink: _simDeepLink);
            var lines = res.Steps.Select(s => $"#{s.Index + 1} [{s.Action}] {s.Detail}").Concat(res.Problems.Concat(res.Layout).Select(p => $"[WARN] {p}"));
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

    /// <summary>Runs a simulation command that produces contact-sheet frames and renders the first page in the viewport.</summary>
    private async Task RunIntoViewportAsync(string busyText, Func<string, Task<(bool Ok, List<string> Pages, IEnumerable<string> Lines, string Done, string? Error)>> work)
    {
        if (_isBusy) return;
        var projectDir = GetProjectDir();
        if (!Directory.Exists(projectDir))
        {
            StatusText.Text = "Select a valid channel project folder first.";
            return;
        }
        SetBusy(true, busyText);
        try
        {
            var (ok, pages, lines, done, error) = await work(projectDir);
            SimLogBox.Text = string.Join(Environment.NewLine, lines);
            if (pages.Count > 0 && File.Exists(pages[0]))
            {
                var firstPage = pages[0];
                SimViewportImage.Source = await Task.Run(() => LoadBitmapNoLock(firstPage));
                SimPlaceholderText.Visibility = Visibility.Collapsed;
                SimTelemetryText.Text = $"Contact sheet  |  1920x1080{(pages.Count > 1 ? $"  |  page 1 of {pages.Count}" : string.Empty)}";
            }
            StatusText.Text = ok ? done : $"Failed: {error}";
            if (!ok) AppendSimLog($"[ERROR] {error}");
        }
        catch (Exception ex)
        {
            StatusText.Text = $"Simulation error: {ex.Message}";
            AppendSimLog($"[SIM ERROR] {ex.Message}");
        }
        finally
        {
            SetBusy(false, StatusText.Text);
        }
    }

    private static BitmapImage LoadBitmapNoLock(string filePath)
    {
        var bytes = File.ReadAllBytes(filePath);
        using var ms = new MemoryStream(bytes);
        var bmp = new BitmapImage();
        bmp.BeginInit();
        bmp.CacheOption = BitmapCacheOption.OnLoad;
        bmp.StreamSource = ms;
        bmp.EndInit();
        bmp.Freeze();
        return bmp;
    }

    private void AppendSimLog(string line)
    {
        SimLogBox.Text = string.IsNullOrWhiteSpace(SimLogBox.Text)
            ? line
            : $"{SimLogBox.Text}{Environment.NewLine}{line}";
        SimLogBox.ScrollToEnd();
    }

    private void AppendDeviceLog(string line)
    {
        DeviceConsoleBox.Text = string.IsNullOrWhiteSpace(DeviceConsoleBox.Text)
            ? line
            : $"{DeviceConsoleBox.Text}{Environment.NewLine}{line}";
        DeviceConsoleBox.ScrollToEnd();
    }

    private bool TryGetDevicePorts(out int ecpPort, out int devPort, out int telnetPort)
    {
        var ok1 = int.TryParse(DeviceEcpPortBox.Text.Trim(), out ecpPort) && LanHostValidator.IsValidPort(ecpPort);
        var ok2 = int.TryParse(DeviceDevPortBox.Text.Trim(), out devPort) && LanHostValidator.IsValidPort(devPort);
        var ok3 = int.TryParse(DeviceTelnetPortBox.Text.Trim(), out telnetPort) && LanHostValidator.IsValidPort(telnetPort);
        return ok1 && ok2 && ok3;
    }

    private async void DiscoverLanBtn_Click(object sender, RoutedEventArgs e)
    {
        if (_isBusy) return;
        SetBusy(true, "Scanning local LAN via SSDP (roku:ecp)...");
        try
        {
            var res = await _bridge.DiscoverDevicesAsync(2000);
            if (res.Devices.Count == 0)
            {
                AppendDeviceLog("[SSDP] No Roku devices replied on LAN. Verify Roku is powered on and on the same subnet.");
                StatusText.Text = "SSDP discovery finished (0 devices found)";
            }
            else
            {
                DeviceHostBox.Text = res.Devices[0].Ip;
                DeviceEcpPortBox.Text = res.Devices[0].Port.ToString();
                foreach (var d in res.Devices)
                {
                    AppendDeviceLog($"[SSDP] Found Roku at {d.Ip}:{d.Port} ({d.Server})");
                }
                StatusText.Text = $"Discovered {FormatCount(res.Devices.Count, "Roku device", "Roku devices")} on LAN";
            }
        }
        catch (Exception ex)
        {
            AppendDeviceLog($"[SSDP ERROR] {ex.Message}");
            StatusText.Text = "SSDP discovery failed";
        }
        finally
        {
            SetBusy(false, StatusText.Text);
        }
    }

    private async void DeviceInfoBtn_Click(object sender, RoutedEventArgs e)
    {
        if (_isBusy) return;
        if (!TryGetDevicePorts(out var ecpPort, out _, out _))
        {
            AppendDeviceLog("[ERROR] Invalid port number.");
            return;
        }
        var host = DeviceHostBox.Text.Trim();
        var check = LanHostValidator.Validate(host);
        if (!check.IsAllowed)
        {
            AppendDeviceLog($"[BLOCKED] {check.ErrorMessage}");
            StatusText.Text = check.ErrorMessage ?? "Blocked host";
            return;
        }

        SetBusy(true, $"Querying ECP device info on {check.NormalizedHost}:{ecpPort}...");
        try
        {
            var info = await _bridge.GetDeviceInfoAsync(check.NormalizedHost, ecpPort);
            if (info.Ok)
            {
                var summary = $"{info.FriendlyName} ({info.modelOrFallback()})  |  OS {info.SoftwareVersion}  |  UI {info.UiResolution}  |  DevMode={(info.DeveloperEnabled ? "Enabled" : "Off")}";
                DeviceSummaryText.Text = summary;
                AppendDeviceLog($"[ECP INFO] {summary}");
                StatusText.Text = $"Connected to {info.FriendlyName}";
            }
            else
            {
                AppendDeviceLog($"[ECP ERROR] {info.Error}");
                StatusText.Text = $"Device info failed: {info.Error}";
            }
        }
        catch (Exception ex)
        {
            AppendDeviceLog($"[ECP ERROR] {ex.Message}");
        }
        finally
        {
            SetBusy(false, StatusText.Text);
        }
    }

    private async void DeviceSideloadBtn_Click(object sender, RoutedEventArgs e)
    {
        if (_isBusy) return;
        if (!TryGetDevicePorts(out _, out var devPort, out _)) return;
        var host = DeviceHostBox.Text.Trim();
        var check = LanHostValidator.Validate(host);
        if (!check.IsAllowed)
        {
            AppendDeviceLog($"[BLOCKED] {check.ErrorMessage}");
            return;
        }
        var pass = DevicePasswordBox.Password;
        if (string.IsNullOrEmpty(pass))
        {
            AppendDeviceLog("[AUTH] Enter your Roku developer password first (never saved to disk).");
            return;
        }

        SetBusy(true, $"Building & sideloading channel to {check.NormalizedHost}...");
        try
        {
            var projectDir = GetProjectDir();
            var zipPath = _lastBuiltZip;
            // Never sideload a stale zip that was built from a different project than the one selected now
            if (string.IsNullOrWhiteSpace(zipPath) || !File.Exists(zipPath)
                || !string.Equals(_lastBuiltProjectDir, projectDir, StringComparison.OrdinalIgnoreCase))
            {
                if (!Directory.Exists(projectDir))
                {
                    AppendDeviceLog("[BUILD FAIL] Select a valid channel project folder first.");
                    return;
                }
                var built = await _bridge.BuildChannelAsync(projectDir);
                if (!built.Ok)
                {
                    AppendDeviceLog($"[BUILD FAIL] {built.Error}");
                    return;
                }
                zipPath = built.OutputZip;
                _lastBuiltZip = zipPath;
                _lastBuiltProjectDir = projectDir;
            }

            var res = await _bridge.InstallZipAsync(check.NormalizedHost, zipPath, pass, devPort);
            AppendDeviceLog(res.Ok ? $"[SIDELOAD] {res.Message}" : $"[SIDELOAD ERROR] {res.Error}");
            StatusText.Text = res.Ok ? res.Message : $"Sideload failed: {res.Error}";
        }
        catch (Exception ex)
        {
            AppendDeviceLog($"[SIDELOAD ERROR] {ex.Message}");
        }
        finally
        {
            SetBusy(false, StatusText.Text);
        }
    }

    private async void DeviceScreenshotBtn_Click(object sender, RoutedEventArgs e)
    {
        if (_isBusy) return;
        if (!TryGetDevicePorts(out _, out var devPort, out _)) return;
        var host = DeviceHostBox.Text.Trim();
        var check = LanHostValidator.Validate(host);
        if (!check.IsAllowed)
        {
            AppendDeviceLog($"[BLOCKED] {check.ErrorMessage}");
            return;
        }
        var pass = DevicePasswordBox.Password;
        if (string.IsNullOrEmpty(pass))
        {
            AppendDeviceLog("[AUTH] Enter your Roku developer password to grab a device screenshot.");
            return;
        }

        SetBusy(true, $"Capturing screenshot from {check.NormalizedHost}...");
        try
        {
            var outPath = Path.Combine(_framesDir, "device-capture.jpg");
            var res = await _bridge.CaptureDeviceScreenshotAsync(check.NormalizedHost, outPath, pass, devPort);
            if (res.Ok && File.Exists(outPath))
            {
                DeviceScreenshotImage.Source = await Task.Run(() => LoadBitmapNoLock(outPath));
                DeviceScreenshotHint.Visibility = Visibility.Collapsed;
                AppendDeviceLog($"[SCREENSHOT] {res.Message}");
                StatusText.Text = res.Message;
            }
            else
            {
                AppendDeviceLog($"[SCREENSHOT ERROR] {res.Error}");
                StatusText.Text = $"Screenshot failed: {res.Error}";
            }
        }
        catch (Exception ex)
        {
            AppendDeviceLog($"[SCREENSHOT ERROR] {ex.Message}");
        }
        finally
        {
            SetBusy(false, StatusText.Text);
        }
    }

    private async void DeviceLogsBtn_Click(object sender, RoutedEventArgs e)
    {
        if (_isBusy) return;
        if (!TryGetDevicePorts(out _, out _, out var telnetPort)) return;
        var host = DeviceHostBox.Text.Trim();
        var check = LanHostValidator.Validate(host);
        if (!check.IsAllowed)
        {
            AppendDeviceLog($"[BLOCKED] {check.ErrorMessage}");
            return;
        }

        SetBusy(true, $"Reading bounded Telnet debug console ({check.NormalizedHost}:{telnetPort})...");
        try
        {
            var res = await _bridge.ReadTelnetLogsAsync(check.NormalizedHost, telnetPort, 2500, 150);
            if (res.Ok && res.Lines is not null)
            {
                AppendDeviceLog($"--- Telnet :8085 ({res.Lines.Count} lines) ---");
                foreach (var line in res.Lines)
                {
                    AppendDeviceLog(line);
                }
                StatusText.Text = res.Message;
            }
            else
            {
                AppendDeviceLog($"[TELNET ERROR] {res.Error}");
                StatusText.Text = $"Telnet log capture failed: {res.Error}";
            }
        }
        catch (Exception ex)
        {
            AppendDeviceLog($"[TELNET ERROR] {ex.Message}");
        }
        finally
        {
            SetBusy(false, StatusText.Text);
        }
    }

    private async void DevicePackageBtn_Click(object sender, RoutedEventArgs e)
    {
        if (_isBusy) return;
        if (!TryGetDevicePorts(out _, out var devPort, out _)) return;
        var host = DeviceHostBox.Text.Trim();
        var check = LanHostValidator.Validate(host);
        if (!check.IsAllowed)
        {
            AppendDeviceLog($"[BLOCKED] {check.ErrorMessage}");
            return;
        }
        var devPass = DevicePasswordBox.Password;
        var signPass = SigningPasswordBox.Password;
        if (string.IsNullOrEmpty(devPass) || string.IsNullOrEmpty(signPass))
        {
            AppendDeviceLog("[AUTH] Both developer password and hardware signing password are required to package a signed .pkg.");
            return;
        }

        SetBusy(true, $"Requesting hardware-signed .pkg from {check.NormalizedHost}...");
        try
        {
            var projectDir = GetProjectDir();
            var appName = Path.GetFileName(projectDir.TrimEnd('\\', '/'));
            if (string.IsNullOrWhiteSpace(appName)) appName = "RokuChannel";
            var outPkg = Path.Combine(Directory.Exists(projectDir) ? Path.Combine(projectDir, "dist") : Path.GetTempPath(), $"{appName}.pkg");

            var res = await _bridge.PackageSignedAsync(check.NormalizedHost, appName, outPkg, devPass, signPass, devPort);
            AppendDeviceLog(res.Ok ? $"[PACKAGE] {res.Message}" : $"[PACKAGE ERROR] {res.Error}");
            StatusText.Text = res.Ok ? res.Message : $"Packaging failed: {res.Error}";
        }
        catch (Exception ex)
        {
            AppendDeviceLog($"[PACKAGE ERROR] {ex.Message}");
        }
        finally
        {
            SetBusy(false, StatusText.Text);
        }
    }

    private async void LanRemoteKey_Click(object sender, RoutedEventArgs e)
    {
        if (_isBusy || sender is not Button btn || btn.Tag is not string key) return;
        if (!TryGetDevicePorts(out var ecpPort, out _, out _)) return;
        var host = DeviceHostBox.Text.Trim();
        var check = LanHostValidator.Validate(host);
        if (!check.IsAllowed)
        {
            AppendDeviceLog($"[BLOCKED] {check.ErrorMessage}");
            return;
        }

        SetBusy(true, $"Sending LAN ECP key '{key}'...");
        try
        {
            var res = await _bridge.SendDeviceKeypressAsync(check.NormalizedHost, key, ecpPort);
            AppendDeviceLog(res.Ok ? $"[ECP KEY] {res.Message}" : $"[ECP KEY ERROR] {res.Error}");
            StatusText.Text = res.Ok ? res.Message : $"Keypress failed: {res.Error}";
        }
        catch (Exception ex)
        {
            AppendDeviceLog($"[ECP KEY ERROR] {ex.Message}");
        }
        finally
        {
            SetBusy(false, StatusText.Text);
        }
    }

    private void CopyMcpConfigBtn_Click(object sender, RoutedEventArgs e)
    {
        RefreshMcpConfigText();
        try
        {
            Clipboard.SetText(McpConfigBox.Text);
            McpCopyStatus.Text = "Copied MCP JSON configuration to clipboard.";
            StatusText.Text = "Copied RokuKit MCP JSON config to clipboard";
        }
        catch (System.Runtime.InteropServices.ExternalException ex)
        {
            // Clipboard is locked by another application; never crash the Studio over it
            McpCopyStatus.Text = $"Clipboard is busy ({ex.Message}). Try again.";
        }
    }

    private void PublisherLink_RequestNavigate(object sender, RequestNavigateEventArgs e)
    {
        e.Handled = true;
        try
        {
            Process.Start(new ProcessStartInfo(_publisherWebsiteUrl) { UseShellExecute = true })?.Dispose();
        }
        catch (Exception ex) when (ex is Win32Exception or InvalidOperationException)
        {
            StatusText.Text = $"Could not open {_publisherWebsiteUrl}: {ex.Message}";
        }
    }

    private static string ResolvePublisherWebsiteUrl(string workspaceRoot)
    {
        foreach (var dir in new[] { AppContext.BaseDirectory, workspaceRoot })
        {
            if (string.IsNullOrWhiteSpace(dir)) continue;
            var candidate = Path.Combine(dir, "brand.json");
            if (!File.Exists(candidate)) continue;
            try
            {
                using var doc = JsonDocument.Parse(File.ReadAllText(candidate));
                if (doc.RootElement.TryGetProperty("website", out var ws) &&
                    ws.ValueKind == JsonValueKind.String &&
                    Uri.TryCreate(ws.GetString()?.Trim(), UriKind.Absolute, out var uri) &&
                    string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase) &&
                    string.Equals(uri.Host, "overbuiltworks.com", StringComparison.OrdinalIgnoreCase))
                {
                    return uri.GetLeftPart(UriPartial.Path).TrimEnd('/');
                }
            }
            catch
            {
                // Fall back to canonical URL if brand.json cannot be parsed
            }
        }
        return DefaultWebsiteUrl;
    }
}

internal static class DeviceInfoExtensions
{
    public static string modelOrFallback(this DeviceInfoDto info)
    {
        return string.IsNullOrWhiteSpace(info.ModelName) ? "Roku" : info.ModelName;
    }
}
