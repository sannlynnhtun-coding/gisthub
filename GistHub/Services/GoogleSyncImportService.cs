using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GistHub.Models;

namespace GistHub.Services;

public sealed record GoogleSyncImportPreview(string Digest, int ConflictingFields);

public static class GoogleSyncImportService
{
    private static readonly Guid ImportNamespace = Guid.Parse("b0ae3617-19b0-5bc4-a042-ec919d443863");

    public static GoogleSyncImportPreview Preview(GoogleSyncScope source, GoogleSyncScope destination,
        IEnumerable<GoogleSyncOperation> sourceCandidates, IEnumerable<GoogleSyncOperation> destinationCandidates)
    {
        if (source.LibraryId != destination.LibraryId)
            throw new InvalidDataException("Cannot merge different GitHub libraries.");

        var local = EncodeCandidates(source, sourceCandidates);
        var remote = EncodeCandidates(destination, destinationCandidates);
        var snapshot = GoogleSyncProtocol.Canonicalize(JsonSerializer.Serialize(new
        {
            Source = source,
            Destination = destination,
            Local = local.Select(item => item.Envelope.PayloadHash),
            Remote = remote.Select(item => item.Envelope.PayloadHash)
        }));
        var conflicts = local.Concat(remote).GroupBy(item => (item.Operation.EntityType, item.Operation.EntityId, item.Operation.Field))
            .Count(field => field.Select(item => (Deleted: item.Operation.Kind == "delete",
                Value: GoogleSyncProtocol.Canonicalize(item.Operation.Value.GetRawText()))).Distinct().Skip(1).Any());

        return new(GoogleSyncProtocol.Hash(snapshot), conflicts);
    }

    public static GoogleSyncOperation ImportRoot(Guid receiptId, GoogleSyncScope destination, GoogleSyncOperation sourceCandidate)
    {
        if (sourceCandidate.LibraryId != destination.LibraryId || receiptId == Guid.Empty)
            throw new InvalidDataException("The import receipt or library does not match.");

        var logicalField = new[] { sourceCandidate.EntityType, sourceCandidate.EntityId, sourceCandidate.Field };
        var name = GoogleSyncProtocol.Canonicalize(JsonSerializer.Serialize(new object[]
        {
            receiptId.ToString("D"), destination.WorkspaceId, logicalField, sourceCandidate.OpId
        }));
        var operation = sourceCandidate with
        {
            OpId = CreateImportId(name).ToString("D"),
            WorkspaceId = destination.WorkspaceId,
            ParentIds = [],
            Kind = sourceCandidate.Kind == "delete" ? "delete" : "set"
        };
        GoogleSyncProtocol.Encode(operation);
        return operation;
    }

    private static Guid CreateImportId(string name)
    {
        var namespaceBytes = ImportNamespace.ToByteArray(bigEndian: true);
        var nameBytes = Encoding.UTF8.GetBytes(name);
        var input = new byte[namespaceBytes.Length + nameBytes.Length];
        namespaceBytes.CopyTo(input, 0);
        nameBytes.CopyTo(input, namespaceBytes.Length);

        var hash = SHA1.HashData(input);
        hash[6] = (byte)((hash[6] & 0x0f) | 0x50);
        hash[8] = (byte)((hash[8] & 0x3f) | 0x80);

        return new Guid(hash.AsSpan(0, 16), bigEndian: true);
    }

    private static (GoogleSyncOperation Operation, GoogleSyncEnvelope Envelope)[] EncodeCandidates(
        GoogleSyncScope scope, IEnumerable<GoogleSyncOperation> candidates)
    {
        return candidates.Select(operation =>
        {
            if (operation.LibraryId != scope.LibraryId || operation.WorkspaceId != scope.WorkspaceId)
                throw new InvalidDataException("An import candidate is out of scope.");

            return (Operation: operation, Envelope: GoogleSyncProtocol.Encode(operation));
        }).DistinctBy(item => item.Envelope.PayloadHash)
            .OrderBy(item => item.Envelope.PayloadHash, StringComparer.Ordinal).ToArray();
    }
}
