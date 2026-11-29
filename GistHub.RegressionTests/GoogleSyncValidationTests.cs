using System.Text.Json;
using GistHub.Models;
using GistHub.Services;

static class GoogleSyncValidationTests
{
    public static void RunAll()
    {
        var row = new GoogleSyncEnvelope("a", "hash", "{\"value\":\"=SUM(1,2)\"}");
        var second = row with { OpId = "b" };
        var empty = new Dictionary<string, GoogleSyncEnvelope>();
        var near = new GoogleSyncUsage(19_999, 0, 24_999);
        Check(GoogleSyncValidation.CanAppend(near, empty, [row]));
        Check(GoogleSyncValidation.CanAppend(near, empty, [second]));
        Check(!GoogleSyncValidation.CanAppend(near, empty, [row, second]));
        Check(!GoogleSyncValidation.CanAppend(new(20_001, 100, 25_001), empty, [row]));
        var known = new Dictionary<string, GoogleSyncEnvelope> { [row.OpId] = row };
        Check(GoogleSyncValidation.CanAppend(new(19_999, GoogleSyncValidation.JournalBytes - 1, 24_998), known, [row, row]));
        Check(!GoogleSyncValidation.CanAppend(new(1, GoogleSyncValidation.JournalBytes, 1), known, [row]));
        var size = System.Text.Encoding.UTF8.GetByteCount(row.PayloadJson);
        Check(GoogleSyncValidation.CanAppend(new(0, GoogleSyncValidation.JournalBytes - size, 0), empty, [row]));
        Check(!GoogleSyncValidation.CanAppend(new(0, GoogleSyncValidation.JournalBytes - size + 1, 0), empty, [row]));
        GoogleSyncValidation.ValidateLabel("=SUM(1,2)");
        Reject(() => GoogleSyncValidation.ValidateLabel("<b>HTML</b>"));
        Reject(() => GoogleSyncValidation.ValidateLabel(" untrimmed "));
        var exact = new string('é', GoogleSyncValidation.OperationBytes / 2);
        GoogleSyncValidation.ValidateOperationSize(exact);
        Reject(() => GoogleSyncValidation.ValidateOperationSize(exact + "a"));
        Reject(() => GoogleSyncValidation.EncodeAppendRequest(Enumerable.Repeat(row, 101).ToArray()));
        Reject(() => GoogleSyncValidation.EncodeAppendRequest(Enumerable.Repeat(row with { PayloadJson = exact }, 100).ToArray()));
        using var request = JsonDocument.Parse(GoogleSyncValidation.EncodeAppendRequest([row]));
        Check(request.RootElement.GetProperty("values")[0][2].GetString() == row.PayloadJson);
        Console.WriteLine("PASS: Google sync UTF-8 and encoded batch limits, capacity and literal formula text.");
    }

    private static void Check(bool result)
    {
        if (!result) throw new InvalidOperationException("Google sync validation assertion failed.");
    }

    private static void Reject(Action action)
    {
        try { action(); }
        catch (InvalidDataException) { return; }
        throw new InvalidOperationException("Expected Google sync validation to reject the input.");
    }
}
