using System.Text;

namespace GistHub.Services;

public static class GoogleSyncOrdering
{
    private const string Digits = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    public const int MaxLength = 128;

    public static int Compare(string first, string firstGistId, string second, string secondGistId)
    {
        var order = StringComparer.Ordinal.Compare(first, second);
        return order == 0 ? StringComparer.Ordinal.Compare(firstGistId, secondGistId) : order;
    }

    public static string Between(string? lower, string? upper)
    {
        Validate(lower);
        Validate(upper);
        if (lower is not null && upper is not null && StringComparer.Ordinal.Compare(lower, upper) >= 0)
            throw new ArgumentException("Position bounds must be strictly ordered.");

        var token = new StringBuilder();
        for (var index = 0; index < MaxLength; index++)
        {
            var low = lower is not null && index < lower.Length ? Digits.IndexOf(lower[index]) : 0;
            var high = upper is not null && index < upper.Length ? Digits.IndexOf(upper[index]) : Digits.Length;
            if (high - low > 1)
            {
                token.Append(Digits[low + (high - low) / 2]);
                return token.ToString();
            }

            token.Append(Digits[low]);
            if (low < high)
                upper = null;
        }

        throw new InvalidOperationException("Bookmark position capacity reached.");
    }

    private static void Validate(string? token)
    {
        if (token is not null && (token.Length is 0 or > MaxLength ||
            token[^1] == Digits[0] || token.Any(character => !Digits.Contains(character))))
            throw new ArgumentException("Invalid bookmark position token.");
    }
}
