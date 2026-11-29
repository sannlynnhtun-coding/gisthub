using Microsoft.AspNetCore.Components.Web;
using Microsoft.AspNetCore.Components.WebAssembly.Hosting;
using GistHub;
using GistHub.Models;
using GistHub.Services;

var builder = WebAssemblyHostBuilder.CreateDefault(args);
builder.RootComponents.Add<App>("#app");
builder.RootComponents.Add<HeadOutlet>("head::after");

// Register Services
builder.Services.AddScoped(sp => new HttpClient { BaseAddress = new Uri(builder.HostEnvironment.BaseAddress) });
var githubApiBaseUrl = builder.HostEnvironment.IsDevelopment() || new Uri(builder.HostEnvironment.BaseAddress).IsLoopback
    ? "https://api.github.com"
    : new Uri(new Uri(builder.HostEnvironment.BaseAddress), "api/github").ToString();
builder.Services.AddScoped<IGithubService>(sp =>
    new GithubService(sp.GetRequiredService<HttpClient>(), githubApiBaseUrl, sp.GetRequiredService<Microsoft.JSInterop.IJSRuntime>()));
builder.Services.AddScoped<IStorageService, IndexedDbService>();
builder.Services.AddScoped<GoogleSyncStore>();
builder.Services.AddScoped<GoogleSyncConnectionService>();
builder.Services.AddScoped<GoogleSyncInitialMerge>();
builder.Services.AddSingleton(builder.Configuration.GetSection(GoogleSyncOptions.SectionName).Get<GoogleSyncOptions>() ?? new());
builder.Services.AddScoped<GistSearchService>();
builder.Services.AddScoped<GistSyncService>();
builder.Services.AddScoped<DiagramGistService>();
builder.Services.AddScoped<AppState>();
builder.Services.AddScoped<ToolDraftStore>();

await builder.Build().RunAsync();
