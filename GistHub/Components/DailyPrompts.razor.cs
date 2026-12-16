using System.Text.RegularExpressions;
using GistHub.Models;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.JSInterop;

namespace GistHub.Components;

public partial class DailyPrompts : IAsyncDisposable
{
    [Parameter] public string? Username { get; set; }
    [Parameter] public IReadOnlyList<LocalGist> Bookmarks { get; set; } = [];
    [Inject] private IJSRuntime JS { get; set; } = default!;
    [Inject] private NavigationManager Navigation { get; set; } = default!;
    [SupplyParameterFromQuery(Name = "prompts")] private string? PromptScope { get; set; }

    private sealed record Prompt(string Id, string Title, string Body, string Category, string Tags);
    private sealed record Usage(int Count, long Last);

    private sealed class Library
    {
        public List<Prompt> Prompts { get; set; } = [];
        public HashSet<string> Favorites { get; set; } = [];
        public HashSet<string> Pins { get; set; } = [];
        public Dictionary<string, Usage> Copies { get; set; } = [];
        public string View { get; set; } = "Grid";
    }

    private static readonly string[] Views = ["Grid", "Compact list", "List + preview"];
    private static readonly string[] Filters = ["All prompts", "Pinned", "Favorites", "Recently used", "Most used", "Templates"];
    private static readonly string[] ScopeKeys = ["", "pinned", "favorites", "recent", "frequent", "templates"];
    private string? previousScope;

    protected override void OnParametersSet()
    {
        if (previousScope == PromptScope) return;
        previousScope = PromptScope;
        ChooseFilter(Filters[Math.Max(0, Array.IndexOf(ScopeKeys, PromptScope))]);
    }

    private void NavigateFilter(string value)
    {
        ChooseFilter(value);
        var key = ScopeKeys[Array.IndexOf(Filters, value)];
        var uri = Navigation.GetUriWithQueryParameter("prompts", key.Length == 0 ? null : key);
        if (uri != Navigation.Uri) Navigation.NavigateTo(uri);
    }
    private static readonly Regex Field = new(@"\{\{([^{}\r\n]*[^\s{}][^{}\r\n]*)\}\}");
    private Library library = new();
    private readonly List<Prompt> bookmarks = [];
    private readonly Dictionary<string, List<Prompt>> otherFiles = [];
    private readonly List<Prompt> chosen = [];
    private readonly Dictionary<string, string> values = new(StringComparer.Ordinal);
    private List<Prompt> matches = [];
    private string[] categories = [];
    private string filter = Filters[0], category = "", query = "";
    private string title = "", body = "", group = "", tags = "";
    private bool pin, favorite, selecting, disposed, blocked, bound;
    private int copyRevision;
    private string? selected, copied, editing, panel, storageError, error;
    private string template = "";
    private Prompt[] batch = [];
    private ElementReference root, dialog, searchInput;
    private bool resetScroll;
    private IJSObjectReference? module;
    private string Key => "daily-prompts.v1:" + (string.IsNullOrWhiteSpace(Username) ? "guest" : "github:" + Username.ToLowerInvariant());
    private Prompt? Current => matches.FirstOrDefault(p => p.Id == selected);
    private static bool IsGist(Prompt p) => p.Id.StartsWith("gist:", StringComparison.Ordinal);
    private static string GistUrl(Prompt p) => "/view/" + Uri.EscapeDataString(p.Id[5..]);
    private static bool Contains(Prompt p, string word)
    {
        const StringComparison comparison = StringComparison.OrdinalIgnoreCase;
        return p.Title.Contains(word, comparison) || p.Category.Contains(word, comparison) ||
            p.Tags.Contains(word, comparison) || p.Body.Contains(word, comparison);
    }

    private static string Excerpt(Prompt p) => p.Body.Length switch
    {
        0 => "Open this gist to load its content.",
        > 240 => p.Body[..240] + "…",
        _ => p.Body
    };

    private static bool HasFields(string text) => Field.IsMatch(text);
    private string Filled => Field.Replace(template, match =>
        values[match.Groups[1].Value.Trim()] is { Length: > 0 } value ? value : match.Value);
    private int Count(Prompt p) => library.Copies.GetValueOrDefault(p.Id)?.Count ?? 0;

    protected override async Task OnInitializedAsync()
    {
        foreach (var gist in Bookmarks)
        {
            var file = gist.Files.Values.FirstOrDefault();
            var name = string.IsNullOrWhiteSpace(gist.Description) ? file?.Filename ?? "Untitled gist" : gist.Description;
            var keywords = string.Join(" ", gist.Tags.Concat(gist.CollectionNames));
            var prompt = new Prompt("gist:" + gist.Id, name, file?.Content ?? "",
                gist.CollectionNames.FirstOrDefault() ?? "Bookmarks", keywords + " " + gist.Files.Keys.FirstOrDefault());
            bookmarks.Add(prompt);
            if (gist.Files.Count > 1)
            {
                otherFiles[prompt.Id] = gist.Files.Skip(1).Select(entry => prompt with
                {
                    Title = name + " · " + entry.Key,
                    Body = entry.Value.Content ?? "",
                    Tags = keywords + " " + entry.Key
                }).ToList();
            }
        }

        try
        {
            module = await JS.InvokeAsync<IJSObjectReference>("import", "./js/dailyPrompts.js");
            if (disposed)
            {
                await module.DisposeAsync();
                return;
            }

            var saved = await module.InvokeAsync<Library?>("load", Key);
            if (saved is not null)
            {
                if (saved.Prompts is null || saved.Copies is null || saved.Favorites is null || saved.Pins is null ||
                    saved.Prompts.Any(p => p is null || p.Id is null || p.Title is null || p.Body is null || p.Tags is null || p.Category is null) ||
                    saved.Copies.Values.Any(value => value is null))
                {
                    throw new System.Text.Json.JsonException();
                }

                library = saved;
                if (!Views.Contains(library.View)) library.View = Views[0];
            }
        }
        catch (Exception ex) when (ex is JSException or System.Text.Json.JsonException)
        {
            blocked = true;
            storageError = "Could not read browser storage. Existing data was left untouched. Changes will only last on this page.";
        }

        Refresh();
    }

    protected override async Task OnAfterRenderAsync(bool firstRender)
    {
        if (resetScroll && bound && !disposed)
        {
            resetScroll = false;
            await module!.InvokeVoidAsync("resetResults", root);
        }
        if (!bound && module is not null && !disposed)
        {
            bound = true;
            await module.InvokeVoidAsync("bind", root);
        }
    }

    private async Task SaveAsync()
    {
        if (blocked || module is null || disposed) return;
        try
        {
            var saved = await module.InvokeAsync<bool>("save", Key, library);
            storageError = saved ? null : "Another tab changed your prompts. Copy your unsaved changes before reloading.";
        }
        catch (JSException)
        {
            storageError = "Browser storage is unavailable or full. Changes are only available on this page.";
        }
    }

    private IEnumerable<Prompt> Search(IEnumerable<Prompt> prompts, string[] words)
    {
        foreach (var prompt in prompts)
        {
            if (words.All(word => Contains(prompt, word))) yield return prompt;
            else if (otherFiles.TryGetValue(prompt.Id, out var files) &&
                     files.FirstOrDefault(file => words.All(word => Contains(file, word))) is { } match)
                yield return match;
        }
    }

    private static int Rank(string title, string term)
    {
        const StringComparison comparison = StringComparison.OrdinalIgnoreCase;
        if (term.Length == 0) return 0;
        if (title.Equals(term, comparison)) return 3;
        if (title.StartsWith(term, comparison)) return 2;
        return title.Contains(term, comparison) ? 1 : 0;
    }

    private void Refresh(bool reset = false)
    {
        var all = library.Prompts.Concat(bookmarks).ToList();
        categories = all.Select(p => p.Category).Distinct(StringComparer.OrdinalIgnoreCase).Order().ToArray();
        if (!categories.Contains(category)) category = "";
        var words = query.Split((char[]?)null, StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
        var term = string.Join(" ", words);
        var results = (words.Length == 0 ? all : Search(all, words)).Where(p => (category == "" || category.Equals(p.Category, StringComparison.OrdinalIgnoreCase)) &&
            filter switch
            {
                "Pinned" => library.Pins.Contains(p.Id),
                "Favorites" => library.Favorites.Contains(p.Id),
                "Recently used" or "Most used" => Count(p) > 0,
                "Templates" => HasFields(p.Body),
                _ => true
            });

        matches = results.OrderByDescending(p => Rank(p.Title, term))
            .ThenByDescending(p => filter switch
            {
                "Recently used" => library.Copies[p.Id].Last,
                "Most used" => Count(p),
                _ => library.Pins.Contains(p.Id) ? 1L : 0L
            }).ToList();
        if (reset) resetScroll = true;
        if (reset || Current is null) selected = matches.FirstOrDefault()?.Id;
    }

    private void ChooseFilter(string value)
    {
        filter = value;
        category = query = "";
        Refresh(true);
    }

    private async Task ChangeView(string view)
    {
        library.View = view;
        await SaveAsync();
    }

    private async Task Toggle(HashSet<string> set, string id)
    {
        if (!set.Add(id)) set.Remove(id);
        Refresh();
        await SaveAsync();
    }

    private async Task ClearSearch()
    {
        query = "";
        Refresh(true);
        await searchInput.FocusAsync();
    }

    private async Task SearchKey(KeyboardEventArgs e)
    {
        if (e.CtrlKey || e.AltKey || e.MetaKey) return;
        if (e.Key == "Escape") await ClearSearch();
        else if (Current is { } current)
        {
            if (e.Key == "Enter" && !e.Repeat) await PrepareCopy([current]);
            if (e.Key is "ArrowDown" or "ArrowUp")
            {
                var index = (matches.IndexOf(current) + (e.Key == "ArrowDown" ? 1 : -1) + matches.Count) % matches.Count;
                selected = matches[index].Id;
                await module!.InvokeVoidAsync("reveal", root, index);
            }
        }
    }

    private void Pick(Prompt p)
    {
        if (!chosen.Remove(p)) chosen.Add(p);
    }

    private void ToggleSelection()
    {
        chosen.Clear();
        selecting = !selecting;
    }

    private async Task Show(string name)
    {
        panel = name;
        error = null;
        await module!.InvokeVoidAsync("openPanel", dialog);
    }

    private async Task Close()
    {
        panel = null;
        error = null;
        values.Clear();
        template = "";
        batch = [];
        await module!.InvokeVoidAsync("closePanel", dialog);
    }

    private async Task Edit(Prompt? prompt = null)
    {
        editing = prompt?.Id;
        title = prompt?.Title ?? "";
        body = prompt?.Body ?? "";
        tags = prompt?.Tags ?? "";
        group = prompt?.Category ?? category;
        pin = prompt is null ? filter == "Pinned" : library.Pins.Contains(prompt.Id);
        favorite = prompt is null ? filter == "Favorites" : library.Favorites.Contains(prompt.Id);
        await Show("edit");
    }

    private async Task Commit(bool delete)
    {
        if (!delete && (string.IsNullOrWhiteSpace(title) || string.IsNullOrWhiteSpace(body)))
        {
            error = "Enter a title and prompt.";
            return;
        }

        var id = editing ?? Guid.NewGuid().ToString("N");
        library.Prompts.RemoveAll(p => p.Id == id);
        library.Pins.Remove(id);
        library.Favorites.Remove(id);
        chosen.RemoveAll(p => p.Id == id);
        if (delete)
        {
            library.Copies.Remove(id);
        }
        else
        {
            library.Prompts.Insert(0, new(id, title.Trim(), body, string.IsNullOrWhiteSpace(group) ? "General" : group.Trim(), tags.Trim()));
            if (pin) library.Pins.Add(id);
            if (favorite) library.Favorites.Add(id);
        }

        NavigateFilter(Filters[0]);
        if (!delete) selected = id;
        await SaveAsync();
        await Close();
    }

    private async Task PrepareCopy(Prompt[] items)
    {
        if (items.Length == 0) return;
        if (items.Any(p => string.IsNullOrEmpty(p.Body)))
        {
            error = "Open the gist to load its content before copying.";
            return;
        }
        selected = items[0].Id;
        batch = items;
        template = string.Join("\n\n", items.Select(p => p.Body));
        values.Clear();
        foreach (Match match in Field.Matches(template))
        {
            values.TryAdd(match.Groups[1].Value.Trim(), "");
        }

        if (values.Count > 0) await Show("fill");
        else await CopyAsync(template);
    }

    private Task CopyTemplate() => CopyAsync(template, original: true);

    private async Task CopyAsync(string content, bool original = false)
    {
        if (!original && values.Values.Any(string.IsNullOrWhiteSpace))
        {
            error = "Fill in every field.";
            return;
        }

        var items = batch;
        var success = false;
        try
        {
            success = await JS.InvokeAsync<bool>("copyToClipboard", content);
        }
        catch (JSException) { }

        if (disposed) return;
        if (!success)
        {
            copied = null;
            error = "Could not copy. Focus this page and allow clipboard access.";
            return;
        }

        error = null;
        copied = items[0].Id;
        var last = library.Copies.Values.Select(u => u.Last).DefaultIfEmpty().Max();
        foreach (var p in items) library.Copies[p.Id] = new(Count(p) + 1, ++last);
        if (selecting) ToggleSelection();
        if (panel is not null) await Close();
        Refresh();
        await SaveAsync();
        var revision = ++copyRevision;
        StateHasChanged();
        await Task.Delay(1800);
        if (!disposed && revision == copyRevision) copied = null;
    }

    public async ValueTask DisposeAsync()
    {
        disposed = true;
        if (module is not null)
        {
            await module.InvokeVoidAsync("unbind", root, Key);
            await module.DisposeAsync();
        }
    }
}
