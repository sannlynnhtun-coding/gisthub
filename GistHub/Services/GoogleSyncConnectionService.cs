using GistHub.Models;
using Microsoft.JSInterop;

namespace GistHub.Services;

public sealed class GoogleSyncConnectionService(IJSRuntime js)
{
    public async Task<GoogleSyncConnectionIdentity> InspectAsync(string spreadsheetId, string libraryId)
    {
        await using var module = await js.InvokeAsync<IJSObjectReference>("import", "./js/googleSheetsSync.js");
        return await module.InvokeAsync<GoogleSyncConnectionIdentity>("inspectSyncSpreadsheet", spreadsheetId, libraryId);
    }

    public async Task<GoogleSyncConnectionIdentity> CreateAsync(string libraryId)
    {
        await using var module = await js.InvokeAsync<IJSObjectReference>("import", "./js/googleSheetsSync.js");
        return await module.InvokeAsync<GoogleSyncConnectionIdentity>("createSyncSpreadsheet", libraryId);
    }
}
