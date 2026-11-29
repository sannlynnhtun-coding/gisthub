using GistHub.Models;

namespace GistHub.Services;

public sealed record GoogleSyncMergeSnapshot(GoogleSyncScope Source, GoogleSyncScope Destination,
    IReadOnlyList<GoogleSyncOperation> Local, IReadOnlyList<GoogleSyncOperation> Remote);

public sealed class GoogleSyncInitialMerge(GoogleSyncStore store)
{
    public async Task<GoogleSyncImportReceipt?> ConfirmAsync(string connectionId, GoogleSyncConnectionIdentity identity,
        GoogleSyncMergeConfirmation confirmation, Func<Task<GoogleSyncMergeSnapshot>> readCurrent)
    {
        #region Recheck the confirmed snapshot

        var snapshot = await readCurrent();
        if (snapshot.Destination.LibraryId != identity.GithubUserId || snapshot.Destination.WorkspaceId != identity.WorkspaceId)
            throw new InvalidDataException("The selected sync destination changed.");

        var activeBefore = await store.GetActiveConnectionAsync(identity.GithubUserId);

        var previous = await store.GetImportReceiptAsync(connectionId, confirmation.PreviewDigest);
        var imported = previous?.SourceCandidateMap.Values.ToHashSet(StringComparer.Ordinal);
        var baseline = snapshot.Remote.Where(operation => imported?.Contains(operation.OpId) != true).ToArray();
        var preview = GoogleSyncImportService.Preview(snapshot.Source, snapshot.Destination, snapshot.Local, baseline);
        GoogleSyncImportService.RequireCurrentPreview(confirmation.PreviewDigest, preview);

        #endregion

        #region Persist a retryable receipt and append its pending operations

        var receiptId = previous is null ? Guid.NewGuid() : Guid.Parse(previous.ReceiptId);
        var plan = GoogleSyncImportService.PlanConfirmedRoots(receiptId, preview.Digest, snapshot.Source,
            snapshot.Destination, snapshot.Local, baseline, confirmation.Aliases);
        plan = GoogleSyncImportService.IncludeResolutions(plan, receiptId, snapshot.Local,
            GoogleSyncImportService.CurrentCandidates(snapshot.Destination, baseline),
            confirmation.SelectedCandidates ?? [], snapshot.Destination);
        var expected = plan.Operations.ToDictionary(operation => operation.OpId, GoogleSyncProtocol.Encode, StringComparer.Ordinal);
        var present = snapshot.Remote.Where(operation => imported?.Contains(operation.OpId) == true).ToArray();
        if (present.Any(operation => !expected.TryGetValue(operation.OpId, out var row) || row != GoogleSyncProtocol.Encode(operation)))
            throw new InvalidDataException("A stored import operation did not match the confirmed receipt.");
        var connection = await store.StageConnectionAsync(connectionId, identity);
        if (plan.Operations.Count == 0)
        {
            await ApplyVerifiedAsync(connection, activeBefore?.ConnectionId, snapshot, expected, readCurrent);
            return null;
        }

        var receipt = await store.SaveImportReceiptAsync(new(receiptId.ToString("D"), connectionId,
            preview.Digest, plan.SourceCandidateMap, []));
        var remaining = GoogleSyncImportService.RemainingCandidates(receipt).ToHashSet(StringComparer.Ordinal);
        var rows = plan.Operations.Where(operation => remaining.Contains(operation.OpId))
            .Select(GoogleSyncProtocol.Encode).ToArray();

        foreach (var batch in CreateBatches(rows))
            receipt = await store.AppendImportBatchAsync(connection, receipt, batch);

        #endregion

        await ApplyVerifiedAsync(connection, activeBefore?.ConnectionId, snapshot, expected, readCurrent);
        return receipt;
    }

    private async Task ApplyVerifiedAsync(GoogleSyncConnection connection, string? expectedActiveId,
        GoogleSyncMergeSnapshot approved, IReadOnlyDictionary<string, GoogleSyncEnvelope> expected,
        Func<Task<GoogleSyncMergeSnapshot>> readCurrent)
    {
        var current = await readCurrent();
        if (current.Source != approved.Source || current.Destination != approved.Destination ||
            GoogleSyncImportService.Preview(current.Source, current.Destination, current.Local, []).Digest !=
            GoogleSyncImportService.Preview(approved.Source, approved.Destination, approved.Local, []).Digest)
            throw new InvalidDataException("Local merge inputs changed before the verified result could be applied.");

        var rows = current.Remote.Select(GoogleSyncProtocol.Encode).ToArray();
        var verified = rows.ToLookup(row => row.OpId, StringComparer.Ordinal);
        if (expected.Any(item => !verified[item.Key].Contains(item.Value)))
            throw new InvalidDataException("The destination journal is missing a confirmed import operation.");

        await store.CommitReplayAsync(connection.ConnectionId, approved.Destination, connection.Generation, rows,
            activate: true, expectedActiveId: expectedActiveId);
    }

    private static IEnumerable<IReadOnlyList<GoogleSyncEnvelope>> CreateBatches(IReadOnlyList<GoogleSyncEnvelope> rows)
    {
        var batch = new List<GoogleSyncEnvelope>();
        foreach (var row in rows)
        {
            batch.Add(row);
            try
            {
                GoogleSyncValidation.EncodeAppendRequest(batch);
                continue;
            }
            catch (InvalidDataException) when (batch.Count > 1)
            {
                batch.RemoveAt(batch.Count - 1);
            }

            yield return batch;
            batch = [row];
            GoogleSyncValidation.EncodeAppendRequest(batch);
        }

        if (batch.Count > 0)
            yield return batch;
    }
}
