using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GistHub.Models;

namespace GistHub.Services;

public sealed record GoogleSyncImportPreview(string Digest, int ConflictingFields);
public sealed record GoogleSyncImportAlias(string SourceId, string DestinationId);
public sealed record GoogleSyncMergeConfirmation(string PreviewDigest, IReadOnlyDictionary<string, string> Aliases,
    IReadOnlyList<string>? SelectedCandidates = null);
public sealed record GoogleSyncImportShape(IReadOnlyList<GoogleSyncImportAlias> AliasChoices,
    IReadOnlyList<string> MissingGists, int OverlappingFields);
public sealed record GoogleSyncImportPlan(IReadOnlyList<GoogleSyncOperation> Operations,
    IReadOnlyDictionary<string, string> SourceCandidateMap);

public static class GoogleSyncImportService
{
    private static readonly Guid ImportNamespace = Guid.Parse("b0ae3617-19b0-5bc4-a042-ec919d443863");

    internal static string StableImportId(params string[] parts) =>
        CreateImportId(GoogleSyncProtocol.Canonicalize(JsonSerializer.Serialize(parts))).ToString("D");

    public static string AssignmentKey(string gistId, string collectionId) => EncodePair(gistId, collectionId);

    internal static string AssignmentCollectionId(string key) => DecodePair(key)[1];

    public static string? LegacyLocalTagKey(string gistId, string label, bool isDerived, bool explicitlyConfirmed)
    {
        if (isDerived || !explicitlyConfirmed) return null;

        var trimmed = label.Trim();
        GoogleSyncValidation.ValidateLabel(trimmed);
        return EncodePair(gistId, trimmed.Normalize().ToLowerInvariant());
    }

    public static GoogleSyncImportShape Inspect(IReadOnlyList<GoogleSyncOperation> source,
        IReadOnlyList<GoogleSyncOperation> destination, IReadOnlySet<string> cachedGistIds)
    {
        var destinations = destination.Where(IsCollectionName).ToLookup(
            operation => operation.Value.GetString()!.Trim(), StringComparer.OrdinalIgnoreCase);
        var aliases = source.Where(IsCollectionName)
            .SelectMany(local => destinations[local.Value.GetString()!.Trim()]
                .Where(remote => remote.EntityId != local.EntityId)
                .Select(remote => new GoogleSyncImportAlias(local.EntityId, remote.EntityId)))
            .Distinct().OrderBy(choice => choice.SourceId, StringComparer.Ordinal)
            .ThenBy(choice => choice.DestinationId, StringComparer.Ordinal).ToArray();
        var missing = source.Where(operation => operation.EntityType is "bookmark" or "assignment" or "localTag")
            .Select(operation => operation.EntityType == "bookmark" ? operation.EntityId : DecodePair(operation.EntityId)[0])
            .Where(id => !cachedGistIds.Contains(id))
            .Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal).ToArray();
        var localFields = source.Select(operation => (operation.EntityType, operation.EntityId, operation.Field));
        var remoteFields = destination.Select(operation => (operation.EntityType, operation.EntityId, operation.Field));

        return new(aliases, missing, localFields.Intersect(remoteFields).Count());
    }

    public static void RequireCurrentPreview(string confirmedDigest, GoogleSyncImportPreview current)
    {
        if (!string.Equals(confirmedDigest, current.Digest, StringComparison.Ordinal))
            throw new InvalidDataException("The sync data changed. Refresh the merge preview before confirming.");
    }

    public static IReadOnlyList<string> RemainingCandidates(GoogleSyncImportReceipt receipt)
    {
        var acknowledged = receipt.AcknowledgedOperationIds.ToHashSet(StringComparer.Ordinal);
        return receipt.SourceCandidateMap.Values.Where(id => !acknowledged.Contains(id))
            .Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal).ToArray();
    }

    public static GoogleSyncImportPlan PlanConfirmedRoots(Guid receiptId, string confirmedDigest,
        GoogleSyncScope source, GoogleSyncScope destination, IReadOnlyList<GoogleSyncOperation> local,
        IReadOnlyList<GoogleSyncOperation> remote, IReadOnlyDictionary<string, string> selectedAliases)
    {
        RequireCurrentPreview(confirmedDigest, Preview(source, destination, local, remote));
        var choices = Inspect(local, remote, new HashSet<string>()).AliasChoices.ToLookup(choice => choice.SourceId);
        if (choices.Any(group => !selectedAliases.ContainsKey(group.Key)) ||
            selectedAliases.Any(choice => !choices.Contains(choice.Key) ||
                (choice.Key != choice.Value && !choices[choice.Key].Any(alias => alias.DestinationId == choice.Value))))
            throw new InvalidDataException("Select an explicit alias or keep each same-name collection separate.");

        var operations = new List<GoogleSyncOperation>();
        var mapping = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var candidate in local.OrderBy(operation => operation.OpId, StringComparer.Ordinal))
        {
            if (mapping.ContainsKey(candidate.OpId)) continue;
            var projected = candidate with { EntityId = ProjectEntityId(candidate, selectedAliases) };
            var root = ImportRoot(receiptId, destination, projected);
            operations.Add(root);
            mapping.Add(candidate.OpId, root.OpId);
        }

        return new(operations, mapping);
    }

    private static string ProjectEntityId(GoogleSyncOperation candidate, IReadOnlyDictionary<string, string> aliases)
    {
        if (candidate.EntityType == "collection")
            return aliases.GetValueOrDefault(candidate.EntityId, candidate.EntityId);

        if (candidate.EntityType == "assignment")
        {
            var pair = DecodePair(candidate.EntityId);
            return AssignmentKey(pair[0], aliases.GetValueOrDefault(pair[1], pair[1]));
        }

        if (candidate.EntityType == "localTag")
        {
            var pair = DecodePair(candidate.EntityId);
            return LegacyLocalTagKey(pair[0], pair[1], isDerived: false, explicitlyConfirmed: true)!;
        }

        return candidate.EntityId;
    }

    private static string EncodePair(string first, string second)
    {
        if (string.IsNullOrWhiteSpace(first) || string.IsNullOrWhiteSpace(second))
            throw new InvalidDataException("Import membership keys require both identity parts.");
        return GoogleSyncProtocol.Canonicalize(JsonSerializer.Serialize(new[] { first, second }));
    }

    private static string[] DecodePair(string key)
    {
        try
        {
            var parts = JsonSerializer.Deserialize<string[]>(key);
            if (parts is { Length: 2 } && parts.All(part => !string.IsNullOrWhiteSpace(part))) return parts;
        }
        catch (JsonException error)
        {
            throw new InvalidDataException("Invalid import membership key.", error);
        }

        throw new InvalidDataException("Import membership keys require both identity parts.");
    }

    public static GoogleSyncOperation Resolve(GoogleSyncOperation resolution, GoogleSyncOperation selected,
        IEnumerable<GoogleSyncOperation> displayed)
    {
        var candidates = displayed.ToArray();
        if (selected.Field == "$lifecycle" || candidates.Any(candidate => candidate.Kind == "delete") ||
            !candidates.Any(candidate => candidate.OpId == selected.OpId &&
                GoogleSyncProtocol.Encode(candidate) == GoogleSyncProtocol.Encode(selected)) ||
            candidates.Any(candidate => candidate.WorkspaceId != resolution.WorkspaceId ||
                candidate.LibraryId != resolution.LibraryId || candidate.EntityType != resolution.EntityType ||
                candidate.EntityId != resolution.EntityId || candidate.Field != resolution.Field))
            throw new InvalidDataException("Resolution must reference displayed candidates of the same destination field.");

        return resolution with
        {
            Kind = "resolve", Value = selected.Value,
            ParentIds = candidates.Select(candidate => candidate.OpId).Distinct(StringComparer.Ordinal)
                .Order(StringComparer.Ordinal).ToArray()
        };
    }

    public static GoogleSyncImportPlan IncludeResolutions(GoogleSyncImportPlan plan, Guid receiptId,
        IReadOnlyList<GoogleSyncOperation> local, IReadOnlyList<GoogleSyncOperation> remote,
        IReadOnlyList<string> selections, GoogleSyncScope destination)
    {
        var operations = plan.Operations.ToList();
        var mapping = new Dictionary<string, string>(plan.SourceCandidateMap, StringComparer.Ordinal);
        foreach (var group in SelectableConflicts(local, remote))
        {
            var chosen = group.Where(candidate => selections.Contains(candidate.OpId)).ToArray();
            if (chosen.Length == 0) continue;
            if (chosen.Length != 1) throw new InvalidDataException("Choose one value per sync conflict.");

            GoogleSyncOperation DestinationCandidate(GoogleSyncOperation candidate) =>
                mapping.TryGetValue(candidate.OpId, out var importedId)
                    ? plan.Operations.Single(operation => operation.OpId == importedId)
                    : candidate;

            var selected = DestinationCandidate(chosen[0]);
            var displayed = group.Select(DestinationCandidate).ToArray();
            if (displayed.Any(candidate => candidate.EntityId != selected.EntityId))
                throw new InvalidDataException("The alias changed a conflict. Leave it unresolved and review it after merge.");
            var name = GoogleSyncProtocol.Canonicalize(JsonSerializer.Serialize(new[]
                { "resolution", receiptId.ToString("D"), destination.WorkspaceId, selected.OpId }));
            var resolution = Resolve(selected with { OpId = CreateImportId(name).ToString("D") }, selected, displayed);
            operations.Add(resolution);
            mapping.Add("resolution:" + chosen[0].OpId, resolution.OpId);
        }

        if (mapping.Keys.Count(key => key.StartsWith("resolution:", StringComparison.Ordinal)) != selections.Count)
            throw new InvalidDataException("A selected conflict was not present in the preview.");

        return new(operations, mapping);
    }

    public static IReadOnlyList<GoogleSyncOperation[]> SelectableConflicts(IEnumerable<GoogleSyncOperation> local,
        IEnumerable<GoogleSyncOperation> remote)
    {
        return local.Concat(remote)
            .Where(operation => operation.Field != "$lifecycle" && operation.Kind != "delete")
            .GroupBy(operation => (operation.EntityType, operation.EntityId, operation.Field))
            .Where(group => group.Select(operation => GoogleSyncProtocol.Canonicalize(operation.Value.GetRawText()))
                .Distinct(StringComparer.Ordinal).Skip(1).Any())
            .Select(group => group.DistinctBy(operation => operation.OpId).ToArray()).ToArray();
    }

    public static IReadOnlyList<GoogleSyncOperation> CurrentCandidates(GoogleSyncScope scope, IEnumerable<GoogleSyncOperation> operations)
    {
        var replay = GoogleSyncProtocol.Replay(operations.Select(GoogleSyncProtocol.Encode), scope);
        var ids = replay.Fields.Where(field => field.Key.Field != "$lifecycle")
            .SelectMany(field => field.Candidates).Select(candidate => candidate.OpId).ToHashSet(StringComparer.Ordinal);
        return replay.Operations.Where(operation => ids.Contains(operation.OpId)).ToArray();
    }

    private static bool IsCollectionName(GoogleSyncOperation operation) =>
        operation.EntityType == "collection" && operation.Field == "displayName" &&
        operation.Value.ValueKind == JsonValueKind.String;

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
        }).GroupBy(item => item.Envelope.OpId, StringComparer.Ordinal).Select(group =>
        {
            var first = group.First();
            if (group.Any(item => item.Envelope != first.Envelope))
                throw new InvalidDataException("Operation identity has conflicting import bodies.");
            return first;
        })
            .OrderBy(item => item.Envelope.PayloadHash, StringComparer.Ordinal).ToArray();
    }
}
