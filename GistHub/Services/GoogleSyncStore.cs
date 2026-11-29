using System.Text.Json;
using GistHub.Models;
using Microsoft.JSInterop;

namespace GistHub.Services;

public sealed record GoogleSyncMetadata(string LibraryId, string EntityType, string EntityId, string Field, JsonElement Value);

public sealed class GoogleSyncStore(IJSRuntime js)
{
    public async Task<GoogleSyncConnection?> GetActiveConnectionAsync(string libraryId)
    {
        await using var module = await js.InvokeAsync<IJSObjectReference>("import", "./js/indexedDb.js");
        return await module.InvokeAsync<GoogleSyncConnection?>("getActiveSyncConnection", libraryId);
    }

    public async Task<GoogleSyncConnection> ActivateConnectionAsync(string connectionId,
        GoogleSyncConnectionIdentity identity, string? expectedActiveId)
    {
        await using var module = await js.InvokeAsync<IJSObjectReference>("import", "./js/indexedDb.js");
        return await module.InvokeAsync<GoogleSyncConnection>("activateSyncConnection", connectionId, identity, expectedActiveId);
    }

    public async Task CommitEditAsync(GoogleSyncMetadata metadata, string? connectionId = null, GoogleSyncOperation? operation = null)
    {
        await using var module = await js.InvokeAsync<IJSObjectReference>("import", "./js/indexedDb.js");
        await module.InvokeVoidAsync("commitSyncEdit", metadata, connectionId, operation is null ? null : JournalRow(operation));
    }

    public async Task CommitReplayAsync(string connectionId, GoogleSyncScope scope, long generation, IEnumerable<GoogleSyncEnvelope> envelopes)
    {
        var replay = GoogleSyncProtocol.Replay(envelopes, scope);
        var rows = replay.Operations.Select(JournalRow).ToArray();
        var fields = replay.Fields.Select(field => new
        {
            field.Key.WorkspaceId, field.Key.LibraryId, field.Key.EntityType, field.Key.EntityId, field.Key.Field,
            field.Candidates, field.IsConflict
        }).ToArray();

        await using var module = await js.InvokeAsync<IJSObjectReference>("import", "./js/indexedDb.js");
        await module.InvokeVoidAsync("commitSyncReplay", connectionId, scope, generation, rows, fields);
    }

    private static object JournalRow(GoogleSyncOperation operation)
    {
        var envelope = GoogleSyncProtocol.Encode(operation);

        return new
        {
            operation.WorkspaceId, operation.LibraryId, operation.EntityType, operation.EntityId, operation.Field,
            envelope.OpId, envelope.PayloadHash, envelope.PayloadJson
        };
    }
}
