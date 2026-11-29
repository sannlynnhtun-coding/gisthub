using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using GistHub.Models;

namespace GistHub.Services;

public sealed record GoogleSyncUsage(int DistinctOperations, long BodyBytes, int PhysicalRows);

public static class GoogleSyncValidation
{
    public const int OperationBytes = 20 * 1024;
    public const int BatchBytes = 256 * 1024;
    public const int BatchRows = 100;
    public const int JournalOperations = 20_000;
    public const long JournalBytes = 10 * 1024 * 1024;
    public const int JournalRows = 25_000;

    public static void ValidateOperationSize(string canonicalBody)
    {
        if (Encoding.UTF8.GetByteCount(canonicalBody) > OperationBytes)
            throw new InvalidDataException("Sync operation exceeds the UTF-8 size limit.");
    }

    public static void ValidateLabel(string label)
    {
        if (string.IsNullOrWhiteSpace(label) || label != label.Trim() ||
            Regex.IsMatch(label, @"<(?:/?[A-Za-z][^<>]*|![^<>]*)>"))
            throw new InvalidDataException("Sync labels must be normalized plain text.");
    }

    public static byte[] EncodeAppendRequest(IReadOnlyList<GoogleSyncEnvelope> batch)
    {
        if (batch.Count is < 1 or > BatchRows)
            throw new InvalidDataException("Sync batch exceeds the row limit or is empty.");

        foreach (var operation in batch)
            ValidateOperationSize(operation.PayloadJson);

        var request = JsonSerializer.SerializeToUtf8Bytes(new
        {
            values = batch.Select(row => new[] { row.OpId, row.PayloadHash, row.PayloadJson })
        });

        if (request.Length > BatchBytes)
            throw new InvalidDataException("Sync batch exceeds the encoded request size limit.");

        return request;
    }

    public static bool CanAppend(GoogleSyncUsage usage, IReadOnlyDictionary<string, GoogleSyncEnvelope> verified,
        IReadOnlyList<GoogleSyncEnvelope> batch)
    {
        if (usage.DistinctOperations >= JournalOperations || usage.BodyBytes >= JournalBytes ||
            usage.PhysicalRows >= JournalRows || batch.Count > JournalRows - usage.PhysicalRows)
            return false;

        var additions = new Dictionary<string, GoogleSyncEnvelope>(StringComparer.Ordinal);
        var bytes = usage.BodyBytes;
        foreach (var row in batch)
        {
            if (verified.TryGetValue(row.OpId, out var existing) || additions.TryGetValue(row.OpId, out existing))
            {
                if (existing != row)
                    throw new InvalidDataException("A sync operation ID already has different content.");

                continue;
            }

            additions.Add(row.OpId, row);
            bytes += Encoding.UTF8.GetByteCount(row.PayloadJson);
        }

        return additions.Count <= JournalOperations - usage.DistinctOperations && bytes <= JournalBytes;
    }
}
