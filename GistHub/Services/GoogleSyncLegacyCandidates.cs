using System.Text.Json;
using GistHub.Models;

namespace GistHub.Services;

public static class GoogleSyncLegacyCandidates
{
    public static IReadOnlyList<GoogleSyncOperation> Read(GoogleSyncScope scope, string profileId, IEnumerable<LocalGist> cached,
        bool includeLegacyTags = false, string? theme = null, string? font = null)
    {
        var gists = cached.OrderBy(gist => gist.Id, StringComparer.Ordinal).ToArray();
        var device = GoogleSyncImportService.StableImportId("legacy-device", profileId, scope.LibraryId);
        var operations = new Dictionary<string, GoogleSyncOperation>(StringComparer.Ordinal);
        foreach (var gist in gists)
        {
            if (gist.IsBookmarked)
                Add("bookmark", gist.Id, "present", true);

            var names = gist.CollectionNames.Append(gist.CollectionName).Where(name => !string.IsNullOrWhiteSpace(name))
                .Select(name => name!.Trim()).Order(StringComparer.Ordinal);
            foreach (var name in names)
            {
                var collectionId = GoogleSyncImportService.StableImportId("legacy-collection", scope.LibraryId, name.ToUpperInvariant());
                Add("collection", collectionId, "displayName", name);
                Add("assignment", GoogleSyncImportService.AssignmentKey(gist.Id, collectionId), "present", true);
            }

            if (includeLegacyTags)
            {
                foreach (var label in gist.Tags.Order(StringComparer.Ordinal))
                {
                    var key = GoogleSyncImportService.LegacyLocalTagKey(gist.Id, label, isDerived: false, explicitlyConfirmed: true)!;
                    Add("localTag", key, "present", true);
                    Add("localTag", key, "displayLabel", label.Trim());
                }
            }
        }

        if (!string.IsNullOrWhiteSpace(theme)) Add("appearance", "appearance", "theme", theme);
        if (!string.IsNullOrWhiteSpace(font)) Add("appearance", "appearance", "font", font);

        return operations.Values.ToArray();

        void Add<T>(string entityType, string entityId, string field, T value)
        {
            var id = GoogleSyncImportService.StableImportId("legacy-operation", scope.LibraryId, entityType, entityId, field);
            operations.TryAdd(id, new()
            {
                OpId = id, LibraryId = scope.LibraryId, WorkspaceId = scope.WorkspaceId, DeviceId = device,
                EntityType = entityType, EntityId = entityId, Field = field, Kind = "set",
                Value = JsonSerializer.SerializeToElement(value), ParentIds = [], LogicalCounter = "1"
            });
        }
    }
}
