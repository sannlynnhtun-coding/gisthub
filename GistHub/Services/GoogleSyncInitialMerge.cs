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
        var expected = plan.Operations.ToDictionary(operation => operation.OpId, GoogleSyncProtocol.Encode, StringComparer.Ordinal);
        var present = snapshot.Remote.Where(operation => imported?.Contains(operation.OpId) == true).ToArray();
        if (present.Any(operation => !expected.TryGetValue(operation.OpId, out var row) || row != GoogleSyncProtocol.Encode(operation)))
            throw new InvalidDataException("A stored import operation did not match the confirmed receipt.");
        if (plan.Operations.Count == 0)
            return null;

        var connection = await store.StageConnectionAsync(connectionId, identity);
        var receipt = await store.SaveImportReceiptAsync(new(receiptId.ToString("D"), connectionId,
            preview.Digest, plan.SourceCandidateMap, []));
        var remaining = GoogleSyncImportService.RemainingCandidates(receipt).ToHashSet(StringComparer.Ordinal);
        var rows = plan.Operations.Where(operation => remaining.Contains(operation.OpId))
            .Select(GoogleSyncProtocol.Encode).ToArray();

        foreach (var batch in CreateBatches(rows))
            receipt = await store.AppendImportBatchAsync(connection, receipt, batch);

        #endregion

        return receipt;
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
