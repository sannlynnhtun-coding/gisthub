using GistHub.Services;

static class GoogleSyncOrderingTests
{
    public static void RunAll()
    {
        var tokens = new List<string>();
        var random = new Random(236);
        for (var index = 0; index < 5_000; index++)
        {
            var slot = random.Next(tokens.Count + 1);
            var lower = slot == 0 ? null : tokens[slot - 1];
            var upper = slot == tokens.Count ? null : tokens[slot];
            var token = GoogleSyncOrdering.Between(lower, upper);
            if ((lower is not null && StringComparer.Ordinal.Compare(lower, token) >= 0) ||
                (upper is not null && StringComparer.Ordinal.Compare(token, upper) >= 0))
                throw new InvalidOperationException("Position did not sort strictly inside the requested bounds.");
            tokens.Insert(slot, token);
        }

        var candidate = GoogleSyncOrdering.Between(null, tokens[0]);
        if (GoogleSyncOrdering.Compare(candidate, "a", candidate, "b") >= 0)
            throw new InvalidOperationException("Equal positions must sort by gist ID.");

        try { GoogleSyncOrdering.Between(null, new string('0', GoogleSyncOrdering.MaxLength - 1) + "1"); }
        catch (InvalidOperationException)
        {
            Console.WriteLine("PASS: Google sync ordinal insertion, concurrent position tie-break and exhaustion.");
            return;
        }

        throw new InvalidOperationException("Expected position exhaustion.");
    }
}
