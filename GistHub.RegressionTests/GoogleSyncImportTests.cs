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
        Console.WriteLine("PASS: initial import preview stability, conflict retention, deletion and destination-scoped retry identity.");
    }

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
}
