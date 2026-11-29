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

    public async Task<GoogleSyncImportReceipt> SaveImportReceiptAsync(GoogleSyncImportReceipt receipt)
    {
        await using var module = await js.InvokeAsync<IJSObjectReference>("import", "./js/indexedDb.js");
        return await module.InvokeAsync<GoogleSyncImportReceipt>("saveSyncImportReceipt", receipt);
    }

    public async Task<GoogleSyncConnection> StageConnectionAsync(string connectionId, GoogleSyncConnectionIdentity identity)
    {
        await using var module = await js.InvokeAsync<IJSObjectReference>("import", "./js/indexedDb.js");
        return await module.InvokeAsync<GoogleSyncConnection>("stageSyncConnection", connectionId, identity);
    }

    public async Task<GoogleSyncImportReceipt?> GetImportReceiptAsync(string connectionId, string previewDigest)
    {
        await using var module = await js.InvokeAsync<IJSObjectReference>("import", "./js/indexedDb.js");
        return await module.InvokeAsync<GoogleSyncImportReceipt?>("getSyncImportReceipt", connectionId, previewDigest);
    }

    public async Task<GoogleSyncImportReceipt> AppendImportBatchAsync(GoogleSyncConnection connection,
        GoogleSyncImportReceipt receipt, IReadOnlyList<GoogleSyncEnvelope> batch)
    {
        if (receipt.DestinationConnectionId != connection.ConnectionId)
            throw new InvalidDataException("The import receipt does not match the destination connection.");

        var scope = new GoogleSyncScope(connection.Identity.GithubUserId, connection.Identity.WorkspaceId);
        var allowed = receipt.SourceCandidateMap.Values.ToHashSet(StringComparer.Ordinal);
        foreach (var envelope in batch)
        {
            if (!allowed.Contains(envelope.OpId))
                throw new InvalidDataException("Import batch includes an operation outside the confirmed receipt.");

            GoogleSyncProtocol.Decode(envelope, scope);
        }

        GoogleSyncValidation.EncodeAppendRequest(batch);
        var stored = await SaveImportReceiptAsync(receipt with { AcknowledgedOperationIds = [] });
        var rows = batch.Select(envelope => new[] { envelope.OpId, envelope.PayloadHash, envelope.PayloadJson }).ToArray();
        await using var module = await js.InvokeAsync<IJSObjectReference>("import", "./js/googleSheetsSync.js");
        var verified = await module.InvokeAsync<string[]>("appendConfirmedImport", connection.Identity, rows);
        if (!verified.ToHashSet(StringComparer.Ordinal).SetEquals(batch.Select(row => row.OpId)))
            throw new InvalidDataException("Import read-back did not confirm the expected operation IDs.");

        return await SaveImportReceiptAsync(stored with { AcknowledgedOperationIds = verified });
    }

    public async Task CommitEditAsync(GoogleSyncMetadata metadata, string? connectionId = null, GoogleSyncOperation? operation = null)
    {
        await using var module = await js.InvokeAsync<IJSObjectReference>("import", "./js/indexedDb.js");
        await module.InvokeVoidAsync("commitSyncEdit", metadata, connectionId, operation is null ? null : JournalRow(operation));
    }

    public async Task CommitReplayAsync(string connectionId, GoogleSyncScope scope, long generation,
        IEnumerable<GoogleSyncEnvelope> envelopes, bool activate = false, string? expectedActiveId = null)
    {
        var replay = GoogleSyncProtocol.Replay(envelopes, scope);
        var rows = replay.Operations.Select(JournalRow).ToArray();
        var fields = replay.Fields.Select(field => new
        {
            field.Key.WorkspaceId, field.Key.LibraryId, field.Key.EntityType, field.Key.EntityId, field.Key.Field,
            field.Candidates, field.IsConflict, field.IsSuppressed
        }).ToArray();

        await using var module = await js.InvokeAsync<IJSObjectReference>("import", "./js/indexedDb.js");
        await module.InvokeVoidAsync("commitSyncReplay", connectionId, scope, generation, rows, fields, activate, expectedActiveId);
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
