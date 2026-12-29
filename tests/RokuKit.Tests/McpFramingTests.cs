using System.Text.Json;
using RokuKit.Core;
using Xunit;

namespace RokuKit.Tests;

public sealed class McpFramingTests
{
    [Fact]
    public void ExposedToolsIncludesPartyTestAndCoreTools()
    {
        Assert.Contains("party_test", McpFraming.ExposedTools);
        Assert.Contains("run_channel_script", McpFraming.ExposedTools);
        Assert.Equal(9, McpFraming.ExposedTools.Length);
    }

    [Fact]
    public void BuildsValidClientConfigJson()
    {
        var json = McpFraming.BuildClientConfigJson(@"C:\Tools\RokuKit\runtime\dist\cli.js");
        using var doc = JsonDocument.Parse(json);
        var server = doc.RootElement.GetProperty("mcpServers").GetProperty("rokukit");
        Assert.Equal("node", server.GetProperty("command").GetString());
        var args = server.GetProperty("args");
        Assert.Equal(2, args.GetArrayLength());
        Assert.Equal("mcp", args[1].GetString());
    }

    [Fact]
    public void ValidatesCleanJsonRpcFramesAndRejectsStrayStdout()
    {
        var requestLine = McpFraming.FormatJsonRpcLine("tools/list", id: 7);
        var validReq = McpFraming.ValidateFrameLine(requestLine);
        Assert.True(validReq.IsValid);
        Assert.Equal("tools/list", validReq.Method);

        var validResp = McpFraming.ValidateFrameLine("""{"jsonrpc":"2.0","id":7,"result":{"tools":[]}}""");
        Assert.True(validResp.IsValid);

        var strayPrefix = McpFraming.ValidateFrameLine("""INFO booting {"jsonrpc":"2.0","id":1,"result":{}}""");
        Assert.False(strayPrefix.IsValid);

        var badVersion = McpFraming.ValidateFrameLine("""{"jsonrpc":"1.0","id":1,"method":"ping"}""");
        Assert.False(badVersion.IsValid);
    }
}
