using System;
using LogBrew;

internal static class ServerApiKeyTests
{
    private const string Variable = "LOGBREW_SERVER_API_KEY";

    internal static int Run()
    {
        var previous = Environment.GetEnvironmentVariable(Variable);
        try
        {
            ClientWithoutKeySendsWithServerApiKeyVariable();
            ExplicitKeyWinsOverServerApiKeyVariable();
            MissingKeyNamesTheServerApiKeyVariable();
        }
        finally
        {
            Environment.SetEnvironmentVariable(Variable, previous);
        }

        return 3;
    }

    private static void ClientWithoutKeySendsWithServerApiKeyVariable()
    {
        Environment.SetEnvironmentVariable(Variable, " env-server-key\n");
        var body = AssertSentAuthorization(null, "Bearer env-server-key");
        if (!body.Contains("\"evt_server_key_001\"", StringComparison.Ordinal))
        {
            throw new InvalidOperationException("intake body does not hold the event: " + body);
        }
    }

    private static void ExplicitKeyWinsOverServerApiKeyVariable()
    {
        Environment.SetEnvironmentVariable(Variable, "env-server-key");
        AssertSentAuthorization(" explicit-key\r\n", "Bearer explicit-key");
    }

    private static void MissingKeyNamesTheServerApiKeyVariable()
    {
        Environment.SetEnvironmentVariable(Variable, " \n");
        try
        {
            LogBrewClient.Create(null, "logbrew-dotnet-test", "1.0.0");
        }
        catch (SdkException error) when (error.Code == "configuration_error" && error.Message.Contains(Variable, StringComparison.Ordinal))
        {
            return;
        }

        throw new InvalidOperationException("expected a configuration error naming " + Variable);
    }

    /// <summary>Sends 1 event to a local intake that answers HTTP 202, and returns the body it received.</summary>
    private static string AssertSentAuthorization(string? explicitKey, string expectedAuthorization)
    {
        using var intake = new LocalHttpIntake();
        using var transport = new HttpTransport(intake.Endpoint);
        var client = LogBrewClient.Create(explicitKey, "logbrew-dotnet-test", "1.0.0");
        client.Log("evt_server_key_001", "2026-11-27T10:00:00Z", LogAttributes.Create("first event", "info"));
        var response = client.Flush(transport);
        if (response.StatusCode != 202 || intake.RequestCount != 1)
        {
            throw new InvalidOperationException("flush must send 1 request that gets HTTP 202");
        }

        if (intake.LastAuthorization != expectedAuthorization)
        {
            throw new InvalidOperationException("sent authorization [" + intake.LastAuthorization + "], want [" + expectedAuthorization + "]");
        }

        return intake.LastBody;
    }
}
