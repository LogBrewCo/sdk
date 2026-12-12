using Hangfire;
using LogBrew;
using LogBrew.Hangfire;

// A null apiKey reads LOGBREW_SERVER_API_KEY.
var client = LogBrewClient.CreateAutomatic(
    null,
    "checkout-worker",
    "1.0.0",
    new HttpTransport());

GlobalConfiguration.Configuration.UseLogBrewHangfire(client);
