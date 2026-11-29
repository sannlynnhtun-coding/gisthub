using System.Text.Json;
using GistHub.Models;
using GistHub.Services;

static class GoogleSyncImportTests
{
    public static void RunAll()
    {
        var source = new GoogleSyncScope("9007199254740993", "10000000-0000-4000-8000-000000000001");
        var destination = source with { WorkspaceId = "20000000-0000-4000-8000-000000000001" };
        var device = "30000000-0000-4000-8000-000000000001";
        var a = Operation(1, "collection", "reading", "displayName", "Source", source, device);
        var b = Operation(2, "appearance", "appearance", "theme", "dark", source, device);
        var c = Operation(3, "appearance", "appearance", "font", "roboto", source, device);
        var deletion = Operation(4, "collection", "reading", "$lifecycle", null, source, device) with { Kind = "delete" };
        var remote = Operation(5, "collection", "reading", "displayName", "Destination", destination, device);
        var remoteTheme = Operation(6, "appearance", "appearance", "theme", "light", destination, device);
        var local = new[] { a, b, c, deletion };
        var existing = new[] { remote, remoteTheme };
        var preview = GoogleSyncImportService.Preview(source, destination, local, existing);
        Check(preview.ConflictingFields == 2, "collection and theme differences remain visible");
        Check(GoogleSyncImportService.Preview(source, destination, local.Reverse(), existing.Reverse()).Digest == preview.Digest,
            "preview is independent of source and destination row ordering");
        Check(GoogleSyncImportService.Preview(source, destination, local, [remote]).Digest != preview.Digest, "stale preview is detected");
        var receipt = Guid.Parse("40000000-0000-4000-8000-000000000001");
        var imported = local.Select(op => GoogleSyncImportService.ImportRoot(receipt, destination, op)).ToArray();
        Check(imported.Select(op => op.OpId).Distinct().Count() == local.Length, "each independent candidate receives a stable ID");
        Check(imported.All(op => op.WorkspaceId == destination.WorkspaceId && op.ParentIds.Count == 0), "source parents cannot cross workspaces");
        Check(imported[3].Kind == "delete", "deletion stays a candidate");
        Check(GoogleSyncImportService.ImportRoot(receipt, destination, a with { ParentIds = [b.OpId] }).OpId == imported[0].OpId,
            "receipt retries preserve the same operation ID and do not reuse source parents");
        Check(GoogleSyncImportService.ImportRoot(Guid.NewGuid(), destination, a).OpId != imported[0].OpId, "new receipts have new IDs");

        using var legacy = JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory,
            "Fixtures", "GoogleSheetsSync", "legacy-v4.json")));
        var missingId = legacy.RootElement.GetProperty("expected").GetProperty("metadataOnlyReference").GetString()!;
        var cached = legacy.RootElement.GetProperty("gists").EnumerateArray()
            .Select(gist => gist.GetProperty("id").GetString()!).ToHashSet(StringComparer.Ordinal);
        var missing = Operation(7, "bookmark", missingId, "present", null, source, device) with
        {
            Value = JsonSerializer.SerializeToElement(true)
        };
        var localName = a with { Value = JsonSerializer.SerializeToElement("Reading") };
        var remoteName = remote with { EntityId = "other-reading", Value = JsonSerializer.SerializeToElement("reading") };
        var shape = GoogleSyncImportService.Inspect([localName, missing, b, b], [remoteName, remoteTheme], cached);
        Check(shape.AliasChoices.SequenceEqual([new GoogleSyncImportAlias("reading", "other-reading")]),
            "normalized same-name but distinct collection IDs require an explicit alias");
        Check(shape.MissingGists.SequenceEqual([missingId]) && shape.OverlappingFields == 1,
            "missing gist is reported and repeat stable fields count once");
        var aliasDigest = GoogleSyncImportService.Preview(source, destination, [localName], [remoteName]).Digest;
        Reject(() => GoogleSyncImportService.PlanConfirmedRoots(receipt, aliasDigest, source, destination,
            [localName], [remoteName], new Dictionary<string, string>()));
        var aliased = GoogleSyncImportService.PlanConfirmedRoots(receipt, aliasDigest, source, destination,
            [localName, localName], [remoteName], new Dictionary<string, string> { ["reading"] = "other-reading" });
        Check(aliased.Operations.Single().EntityId == "other-reading" &&
            aliased.SourceCandidateMap[localName.OpId] == aliased.Operations.Single().OpId,
            "explicit aliases map the operation and keep local source provenance");
        var membership = missing with { EntityType = "assignment", EntityId = GoogleSyncImportService.AssignmentKey(missingId, "reading") };
        var tagKey = GoogleSyncImportService.LegacyLocalTagKey(missingId, " Local ", isDerived: false, explicitlyConfirmed: true)!;
        Check(tagKey == GoogleSyncImportService.LegacyLocalTagKey(missingId, "local", false, true),
            "tag membership key normalizes whitespace and case");
        Check(GoogleSyncImportService.LegacyLocalTagKey(missingId, "derived", true, true) is null &&
            GoogleSyncImportService.LegacyLocalTagKey(missingId, "unconfirmed", false, false) is null,
            "derived and unconfirmed legacy tags are excluded");
        var tag = missing with { OpId = IdForTag, EntityType = "localTag", EntityId = tagKey };
        var memberships = new[] { localName, membership, tag };
        var membershipDigest = GoogleSyncImportService.Preview(source, destination, memberships, [remoteName]).Digest;
        var membershipPlan = GoogleSyncImportService.PlanConfirmedRoots(receipt, membershipDigest, source,
            destination, memberships, [remoteName], new Dictionary<string, string> { ["reading"] = "other-reading" });
        Check(membershipPlan.Operations.Single(op => op.EntityType == "assignment").EntityId ==
            GoogleSyncImportService.AssignmentKey(missingId, "other-reading"), "assignment follows selected collection alias");
        Check(membershipPlan.Operations.Single(op => op.EntityType == "localTag").EntityId == tagKey, "tag key survives import");
        var assigned = membershipPlan.Operations.Single(op => op.EntityType == "assignment");
        var collection = membershipPlan.Operations.Single(op => op.EntityType == "collection");
        var deleted = deletion with
        {
            WorkspaceId = destination.WorkspaceId, EntityId = collection.EntityId, ParentIds = [collection.OpId]
        };
        var hidden = GoogleSyncProtocol.Replay(new[] { collection, assigned, deleted }.Select(GoogleSyncProtocol.Encode), destination);
        var hiddenAssignment = hidden.Fields.Single(field => field.Key.EntityType == "assignment");
        Check(hiddenAssignment.IsSuppressed && hiddenAssignment.Candidates.Single().Value.GetBoolean(),
            "collection deletion hides membership without destroying its candidate");
        var restoredCollection = deleted with
        {
            OpId = "50000000-0000-4000-8000-000000000011", Kind = "resolve",
            ParentIds = [deleted.OpId], Value = JsonSerializer.SerializeToElement(true)
        };
        var restoredReplay = GoogleSyncProtocol.Replay(new[] { collection, assigned, deleted, restoredCollection }
            .Select(GoogleSyncProtocol.Encode), destination);
        Check(!restoredReplay.Fields.Single(field => field.Key.EntityType == "assignment").IsSuppressed,
            "restoring the collection reveals retained membership");
        GoogleSyncImportService.RequireCurrentPreview(preview.Digest, preview);
        Reject(() => GoogleSyncImportService.RequireCurrentPreview(preview.Digest,
            GoogleSyncImportService.Preview(source, destination, local, [remote])));

        var resolution = Operation(8, "appearance", "appearance", "theme", "dark", destination, device);
        var choice = GoogleSyncImportService.Resolve(resolution, imported[1], [remoteTheme, imported[1]]);
        Reject(() => GoogleSyncImportService.Resolve(resolution, imported[1], [remoteTheme, b]));
        var discovered = Operation(9, "appearance", "appearance", "theme", "system", destination, device);
        var final = GoogleSyncProtocol.Replay(new[] { remoteTheme, imported[1], imported[2], choice, discovered }
            .Select(GoogleSyncProtocol.Encode), destination);
        var theme = final.Fields.Single(field => field.Key.Field == "theme");
        Check(theme.IsConflict && theme.Candidates.Select(candidate => candidate.OpId).ToHashSet()
            .SetEquals([choice.OpId, discovered.OpId]), "explicit resolution only consumes displayed theme candidates");
        Check(final.Fields.Single(field => field.Key.Field == "font").Candidates.Single().Value.GetString() == "roboto",
            "unrelated font proceeds while new theme conflict remains");
        var resolvePlan = GoogleSyncImportService.IncludeResolutions(
            new([imported[1], imported[2]], new Dictionary<string, string> { [b.OpId] = imported[1].OpId, [c.OpId] = imported[2].OpId }),
            receipt, [b, c], [remoteTheme], [b.OpId], destination);
        var chosenTheme = resolvePlan.Operations.Last();
        Check(chosenTheme.Kind == "resolve" && chosenTheme.ParentIds.ToHashSet().SetEquals([remoteTheme.OpId, imported[1].OpId]),
            "displayed choice produces a destination resolution after its imported parent");
        var fixtureGists = JsonSerializer.Deserialize<LocalGist[]>(legacy.RootElement.GetProperty("gists").GetRawText(),
            new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
        var legacyCandidates = GoogleSyncLegacyCandidates.Read(source, "fixture-profile", fixtureGists);
        Check(legacyCandidates.Any(op => op.EntityType == "assignment") &&
            legacyCandidates.All(op => !GoogleSyncProtocol.Encode(op).PayloadJson.Contains("SYNTHETIC CONTENT", StringComparison.Ordinal)),
            "legacy merge projection excludes copied gist body content");
        Check(legacyCandidates.All(op => op.EntityType is not ("localTag" or "appearance")), "legacy extras require opt-in");
        var extras = GoogleSyncLegacyCandidates.Read(source, "fixture-profile", fixtureGists, true, "dark", "roboto");
        Check(extras.Any(op => op.EntityType == "localTag") && extras.Count(op => op.EntityType == "appearance") == 2,
            "opted-in fixture tags and appearance become preview candidates");

        var receiptRecord = new GoogleSyncImportReceipt(receipt.ToString("D"), "destination", preview.Digest,
            local.Zip(imported).ToDictionary(pair => pair.First.OpId, pair => pair.Second.OpId), [imported[0].OpId]);
        var restored = JsonSerializer.Deserialize<GoogleSyncImportReceipt>(JsonSerializer.Serialize(receiptRecord))!;
        Check(GoogleSyncImportService.RemainingCandidates(restored).ToHashSet()
            .SetEquals(imported.Skip(1).Select(op => op.OpId)), "interrupted receipt resumes only unacknowledged candidates");
        Check(GoogleSyncImportService.ImportRoot(Guid.Parse(restored.ReceiptId), destination, c).OpId == restored.SourceCandidateMap[c.OpId],
            "reopened receipt yields the original destination ID");
        Console.WriteLine("PASS: initial import aliases, missing references, preview refresh, explicit resolution and receipt retry.");
    }

    private const string IdForTag = "50000000-0000-4000-8000-000000000010";

    private static GoogleSyncOperation Operation(int id, string type, string entity, string field, string? value, GoogleSyncScope scope, string device) => new()
    {
        OpId = $"50000000-0000-4000-8000-{id:D12}", WorkspaceId = scope.WorkspaceId, LibraryId = scope.LibraryId,
        DeviceId = device, EntityType = type, EntityId = entity, Field = field, Kind = "set",
        Value = JsonSerializer.SerializeToElement(value), ParentIds = [], LogicalCounter = id.ToString()
    };

    private static void Check(bool result, string detail)
    {
        if (!result) throw new InvalidOperationException("Google sync import: " + detail);
    }

    private static void Reject(Action action)
    {
        try { action(); }
        catch (InvalidDataException) { return; }
        throw new InvalidOperationException("Expected import input rejection.");
    }
}
