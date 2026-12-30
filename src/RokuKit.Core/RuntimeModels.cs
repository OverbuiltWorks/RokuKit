using System.Text.Json.Serialization;

namespace RokuKit.Core;

public sealed class DiagnosticItemDto
{
    [JsonPropertyName("code")] public string Code { get; set; } = string.Empty;
    [JsonPropertyName("severity")] public string Severity { get; set; } = string.Empty;
    [JsonPropertyName("message")] public string Message { get; set; } = string.Empty;
    [JsonPropertyName("file")] public string? File { get; set; }
    [JsonPropertyName("line")] public int? Line { get; set; }
    [JsonPropertyName("source")] public string Source { get; set; } = string.Empty;
}

public sealed class BuildResultDto
{
    [JsonPropertyName("ok")] public bool Ok { get; set; }
    [JsonPropertyName("projectDir")] public string ProjectDir { get; set; } = string.Empty;
    [JsonPropertyName("outputZip")] public string OutputZip { get; set; } = string.Empty;
    [JsonPropertyName("fileCount")] public int FileCount { get; set; }
    [JsonPropertyName("sizeBytes")] public long SizeBytes { get; set; }
    [JsonPropertyName("durationMs")] public long DurationMs { get; set; }
    [JsonPropertyName("diagnostics")] public List<DiagnosticItemDto> Diagnostics { get; set; } = [];
    [JsonPropertyName("warnings")] public List<string> Warnings { get; set; } = [];
    [JsonPropertyName("error")] public string? Error { get; set; }
}

public sealed class CertCheckRuleDto
{
    [JsonPropertyName("id")] public string Id { get; set; } = string.Empty;
    [JsonPropertyName("name")] public string Name { get; set; } = string.Empty;
    [JsonPropertyName("category")] public string Category { get; set; } = string.Empty;
    [JsonPropertyName("status")] public string Status { get; set; } = string.Empty;
    [JsonPropertyName("message")] public string Message { get; set; } = string.Empty;
    [JsonPropertyName("file")] public string? File { get; set; }
    [JsonPropertyName("line")] public int? Line { get; set; }

    [JsonIgnore]
    public string LocationText => string.IsNullOrWhiteSpace(File)
        ? "-"
        : Line.HasValue ? $"{File}:{Line.Value}" : File;
}

public sealed class CheckSummaryDto
{
    [JsonPropertyName("passed")] public int Passed { get; set; }
    [JsonPropertyName("warnings")] public int Warnings { get; set; }
    [JsonPropertyName("errors")] public int Errors { get; set; }
    [JsonPropertyName("totalChecks")] public int TotalChecks { get; set; }
}

public sealed class CheckResultDto
{
    [JsonPropertyName("ok")] public bool Ok { get; set; }
    [JsonPropertyName("projectDir")] public string ProjectDir { get; set; } = string.Empty;
    [JsonPropertyName("channelTitle")] public string ChannelTitle { get; set; } = string.Empty;
    [JsonPropertyName("estimatedZipBytes")] public long EstimatedZipBytes { get; set; }
    [JsonPropertyName("summary")] public CheckSummaryDto Summary { get; set; } = new();
    [JsonPropertyName("checks")] public List<CertCheckRuleDto> Checks { get; set; } = [];
    [JsonPropertyName("diagnostics")] public List<DiagnosticItemDto> Diagnostics { get; set; } = [];
    [JsonPropertyName("durationMs")] public long DurationMs { get; set; }
}

public sealed class TestCaseDto
{
    [JsonPropertyName("name")] public string Name { get; set; } = string.Empty;
    [JsonPropertyName("file")] public string File { get; set; } = string.Empty;
    [JsonPropertyName("passed")] public bool Passed { get; set; }
    [JsonPropertyName("assertions")] public int Assertions { get; set; }
    [JsonPropertyName("durationMs")] public long DurationMs { get; set; }
    [JsonPropertyName("error")] public string? Error { get; set; }
    [JsonPropertyName("output")] public List<string> Output { get; set; } = [];

    [JsonIgnore]
    public string StatusLabel => Passed ? "PASS" : "FAIL";
}

public sealed class TestSummaryDto
{
    [JsonPropertyName("total")] public int Total { get; set; }
    [JsonPropertyName("passed")] public int Passed { get; set; }
    [JsonPropertyName("failed")] public int Failed { get; set; }
    [JsonPropertyName("assertions")] public int Assertions { get; set; }
}

public sealed class TestRunResultDto
{
    [JsonPropertyName("ok")] public bool Ok { get; set; }
    [JsonPropertyName("projectDir")] public string ProjectDir { get; set; } = string.Empty;
    [JsonPropertyName("summary")] public TestSummaryDto Summary { get; set; } = new();
    [JsonPropertyName("tests")] public List<TestCaseDto> Tests { get; set; } = [];
    [JsonPropertyName("stdout")] public List<string> Stdout { get; set; } = [];
    [JsonPropertyName("stderr")] public List<string> Stderr { get; set; } = [];
    [JsonPropertyName("durationMs")] public long DurationMs { get; set; }
    [JsonPropertyName("error")] public string? Error { get; set; }
}

public sealed class SimStepTraceDto
{
    [JsonPropertyName("index")] public int Index { get; set; }
    [JsonPropertyName("action")] public string Action { get; set; } = string.Empty;
    [JsonPropertyName("ok")] public bool Ok { get; set; }
    [JsonPropertyName("detail")] public string Detail { get; set; } = string.Empty;
    [JsonPropertyName("screenshotPath")] public string? ScreenshotPath { get; set; }
    [JsonPropertyName("activeView")] public string ActiveView { get; set; } = string.Empty;
    [JsonPropertyName("selectedIndex")] public int SelectedIndex { get; set; }
    [JsonPropertyName("statusBanner")] public string StatusBanner { get; set; } = string.Empty;
}

public sealed class SimScreenStateDto
{
    [JsonPropertyName("channelTitle")] public string ChannelTitle { get; set; } = string.Empty;
    [JsonPropertyName("resolution")] public string Resolution { get; set; } = string.Empty;
    [JsonPropertyName("activeView")] public string ActiveView { get; set; } = string.Empty;
    [JsonPropertyName("selectedIndex")] public int SelectedIndex { get; set; }
    [JsonPropertyName("isPlaying")] public bool IsPlaying { get; set; }
    [JsonPropertyName("showOptions")] public bool ShowOptions { get; set; }
    [JsonPropertyName("showInfo")] public bool ShowInfo { get; set; }
    [JsonPropertyName("statusBanner")] public string StatusBanner { get; set; } = string.Empty;
    [JsonPropertyName("lastKey")] public string LastKey { get; set; } = string.Empty;
}

public sealed class SimRunResultDto
{
    [JsonPropertyName("ok")] public bool Ok { get; set; }
    [JsonPropertyName("projectDir")] public string ProjectDir { get; set; } = string.Empty;
    [JsonPropertyName("channelTitle")] public string ChannelTitle { get; set; } = string.Empty;
    [JsonPropertyName("width")] public int Width { get; set; }
    [JsonPropertyName("height")] public int Height { get; set; }
    [JsonPropertyName("outDir")] public string OutDir { get; set; } = string.Empty;
    [JsonPropertyName("screenshots")] public List<string> Screenshots { get; set; } = [];
    [JsonPropertyName("steps")] public List<SimStepTraceDto> Steps { get; set; } = [];
    [JsonPropertyName("screenText")] public List<string> ScreenText { get; set; } = [];
    [JsonPropertyName("finalState")] public SimScreenStateDto FinalState { get; set; } = new();
    [JsonPropertyName("engine")] public string Engine { get; set; } = string.Empty;
    [JsonPropertyName("contactSheets")] public List<string> ContactSheets { get; set; } = [];
    [JsonPropertyName("problems")] public List<string> Problems { get; set; } = [];
    [JsonPropertyName("layout")] public List<string> Layout { get; set; } = [];
    [JsonPropertyName("durationMs")] public long DurationMs { get; set; }
    [JsonPropertyName("error")] public string? Error { get; set; }
}

public sealed class PartyStepDto
{
    [JsonPropertyName("index")] public int Index { get; set; }
    [JsonPropertyName("do")] public string Action { get; set; } = string.Empty;
    [JsonPropertyName("ok")] public bool Ok { get; set; }
    [JsonPropertyName("detail")] public string Detail { get; set; } = string.Empty;
    [JsonPropertyName("ms")] public long Ms { get; set; }
}

public sealed class PartyRunResultDto
{
    [JsonPropertyName("ok")] public bool Ok { get; set; }
    [JsonPropertyName("code")] public string Code { get; set; } = string.Empty;
    [JsonPropertyName("steps")] public List<PartyStepDto> Steps { get; set; } = [];
    [JsonPropertyName("frames")] public List<string> Frames { get; set; } = [];
    [JsonPropertyName("sheets")] public List<string> Sheets { get; set; } = [];
    [JsonPropertyName("problems")] public List<string> Problems { get; set; } = [];
    [JsonPropertyName("layout")] public List<string> Layout { get; set; } = [];
    [JsonPropertyName("durationMs")] public long DurationMs { get; set; }
    [JsonPropertyName("error")] public string? Error { get; set; }
}

public sealed class DiscoveredDeviceDto
{
    [JsonPropertyName("ip")] public string Ip { get; set; } = string.Empty;
    [JsonPropertyName("port")] public int Port { get; set; }
    [JsonPropertyName("location")] public string Location { get; set; } = string.Empty;
    [JsonPropertyName("server")] public string Server { get; set; } = string.Empty;
    [JsonPropertyName("deviceName")] public string? DeviceName { get; set; }
    [JsonPropertyName("modelName")] public string? ModelName { get; set; }
    [JsonPropertyName("modelNumber")] public string? ModelNumber { get; set; }
    [JsonPropertyName("softwareVersion")] public string? SoftwareVersion { get; set; }
    [JsonPropertyName("developerEnabled")] public bool? DeveloperEnabled { get; set; }
    [JsonPropertyName("isTv")] public bool? IsTv { get; set; }
}

public sealed class DiscoverResultDto
{
    [JsonPropertyName("ok")] public bool Ok { get; set; }
    [JsonPropertyName("devices")] public List<DiscoveredDeviceDto> Devices { get; set; } = [];
}

public sealed class DeviceInfoDto
{
    [JsonPropertyName("ok")] public bool Ok { get; set; }
    [JsonPropertyName("host")] public string Host { get; set; } = string.Empty;
    [JsonPropertyName("port")] public int Port { get; set; }
    /// <summary>The owner's name for the device. For this screen only; it does not belong in logs or exports.</summary>
    [JsonPropertyName("deviceName")] public string? DeviceName { get; set; }
    [JsonPropertyName("friendlyName")] public string FriendlyName { get; set; } = string.Empty;
    [JsonPropertyName("modelName")] public string ModelName { get; set; } = string.Empty;
    [JsonPropertyName("modelNumber")] public string ModelNumber { get; set; } = string.Empty;
    [JsonPropertyName("softwareVersion")] public string SoftwareVersion { get; set; } = string.Empty;
    [JsonPropertyName("uiResolution")] public string UiResolution { get; set; } = string.Empty;
    [JsonPropertyName("developerEnabled")] public bool DeveloperEnabled { get; set; }
    [JsonPropertyName("isTv")] public bool IsTv { get; set; }
    [JsonPropertyName("error")] public string? Error { get; set; }
}

public sealed class DeviceActionDto
{
    [JsonPropertyName("ok")] public bool Ok { get; set; }
    [JsonPropertyName("action")] public string Action { get; set; } = string.Empty;
    [JsonPropertyName("host")] public string Host { get; set; } = string.Empty;
    [JsonPropertyName("statusCode")] public int? StatusCode { get; set; }
    [JsonPropertyName("message")] public string Message { get; set; } = string.Empty;
    [JsonPropertyName("outputPath")] public string? OutputPath { get; set; }
    [JsonPropertyName("bytesWritten")] public long? BytesWritten { get; set; }
    [JsonPropertyName("lines")] public List<string>? Lines { get; set; }
    [JsonPropertyName("truncated")] public bool? Truncated { get; set; }
    [JsonPropertyName("error")] public string? Error { get; set; }
}
