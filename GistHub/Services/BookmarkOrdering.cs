using GistHub.Models;

namespace GistHub.Services;

public static class BookmarkOrdering
{
    public static IOrderedEnumerable<LocalGist> InBookmarkOrder(this IEnumerable<LocalGist> gists)
        => gists.Where(gist => gist.IsBookmarked)
            .OrderBy(gist => gist.BookmarkOrder > 0 ? 0 : 1)
            .ThenBy(gist => gist.BookmarkOrder > 0 ? gist.BookmarkOrder : int.MaxValue)
            .ThenByDescending(gist => gist.UpdatedAt);
}
