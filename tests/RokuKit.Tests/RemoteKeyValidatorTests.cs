using RokuKit.Core;
using Xunit;

namespace RokuKit.Tests;

public sealed class RemoteKeyValidatorTests
{
    [Theory]
    [InlineData("ok", "Select")]
    [InlineData("Select", "Select")]
    [InlineData("star", "Options")]
    [InlineData("*", "Options")]
    [InlineData("play", "Play")]
    [InlineData("back", "Back")]
    [InlineData("home", "Home")]
    [InlineData("Lit_a", "Lit_a")]
    public void NormalizesValidRokuKeys(string input, string expected)
    {
        var ok = RemoteKeyValidator.TryNormalizeEcpKey(input, out var canonical);
        Assert.True(ok);
        Assert.Equal(expected, canonical);
    }

    [Theory]
    [InlineData("")]
    [InlineData("../launch/dev")]
    [InlineData("Home?evil=1")]
    [InlineData("Select\r\nHost: bad")]
    [InlineData("InvalidButton99")]
    public void RejectsUnsafeOrUnknownKeys(string input)
    {
        Assert.False(RemoteKeyValidator.TryNormalizeEcpKey(input, out _));
    }

    [Fact]
    public void MapsSimulatorDpadActionsCleanly()
    {
        Assert.True(RemoteKeyValidator.TryNormalizeSimulatorAction("OK", out var selectAction));
        Assert.Equal("select", selectAction);

        Assert.True(RemoteKeyValidator.TryNormalizeSimulatorAction("*", out var optionsAction));
        Assert.Equal("options", optionsAction);
    }
}
