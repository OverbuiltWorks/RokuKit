using RokuKit.Core;
using Xunit;

namespace RokuKit.Tests;

public sealed class ManifestParserTests
{
    [Fact]
    public void ParsesValidManifestAndPassesAudit()
    {
        const string text = """
            # Sample channel manifest
            title=RokuKit Demo Channel
            major_version=1
            minor_version=2
            build_version=3
            ui_resolutions=fhd
            supports_input_launch=1
            mm_icon_focus_hd=pkg:/images/channel-poster_hd.png
            mm_icon_focus_fhd=pkg:/images/channel-poster_fhd.png
            splash_screen_hd=pkg:/images/splash-screen_hd.png
            splash_screen_fhd=pkg:/images/splash-screen_fhd.png
            """;

        var manifest = ManifestParser.ParseText(text);
        var audit = ManifestParser.Audit(manifest);

        Assert.Equal("RokuKit Demo Channel", manifest.Title);
        Assert.True(manifest.SupportsInputLaunch);
        Assert.True(audit.IsValid);
        Assert.Empty(audit.MissingKeys);
        Assert.Empty(audit.Errors);
    }

    [Fact]
    public void FlagsMissingKeysBadVersionAndMissingDeepLink()
    {
        const string text = """
            title=Incomplete Channel
            major_version=one
            minor_version=0
            build_version=1
            """;

        var manifest = ManifestParser.ParseText(text);
        var audit = ManifestParser.Audit(manifest);

        Assert.False(audit.IsValid);
        Assert.Contains("splash_screen_fhd", audit.MissingKeys);
        Assert.Contains("mm_icon_focus_fhd", audit.MissingKeys);
        Assert.Contains(audit.Errors, e => e.Contains("major_version", StringComparison.OrdinalIgnoreCase));
        Assert.Contains(audit.Errors, e => e.Contains("supports_input_launch", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public void ReadsPngHeaderDimensionsFromSampleChannelAssets()
    {
        var sampleDir = RuntimeCliBridge.ResolveDefaultSampleChannel();
        Assert.NotNull(sampleDir);

        var splashFhd = File.ReadAllBytes(Path.Combine(sampleDir!, "images", "splash-screen_fhd.png"));
        var iconFhd = File.ReadAllBytes(Path.Combine(sampleDir!, "images", "channel-poster_fhd.png"));

        var splashInfo = ManifestParser.TryReadImageHeader(splashFhd);
        var iconInfo = ManifestParser.TryReadImageHeader(iconFhd);

        Assert.NotNull(splashInfo);
        Assert.Equal("png", splashInfo!.Format);
        Assert.Equal(1920, splashInfo.Width);
        Assert.Equal(1080, splashInfo.Height);

        Assert.NotNull(iconInfo);
        Assert.Equal(540, iconInfo!.Width);
        Assert.Equal(405, iconInfo.Height);
    }
}
