using RokuKit.Core;
using Xunit;

namespace RokuKit.Tests;

public sealed class LanHostValidatorTests
{
    [Theory]
    [InlineData("192.168.1.42")]
    [InlineData("10.0.0.15")]
    [InlineData("172.16.4.8")]
    [InlineData("172.31.255.1")]
    [InlineData("127.0.0.1")]
    [InlineData("localhost")]
    [InlineData("::1")]
    [InlineData("livingroom-roku.local")]
    public void AllowsLocalLanAndLoopbackHosts(string host)
    {
        var res = LanHostValidator.Validate(host);
        Assert.True(res.IsAllowed, res.ErrorMessage);
        Assert.False(string.IsNullOrWhiteSpace(res.NormalizedHost));
    }

    [Theory]
    [InlineData("169.254.169.254")]
    [InlineData("169.254.0.1")]
    [InlineData("metadata.google.internal")]
    [InlineData("8.8.8.8")]
    [InlineData("1.1.1.1")]
    [InlineData("172.32.0.1")]
    [InlineData("0.0.0.0")]
    [InlineData("example.com")]
    [InlineData("192.168.1.10/evil")]
    [InlineData("192.168.1.10@169.254.169.254")]
    [InlineData("")]
    public void BlocksCloudMetadataPublicIpsAndInjectionHosts(string host)
    {
        var res = LanHostValidator.Validate(host);
        Assert.False(res.IsAllowed);
        Assert.False(string.IsNullOrWhiteSpace(res.ErrorMessage));
    }
}
