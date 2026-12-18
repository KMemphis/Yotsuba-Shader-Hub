using YotsubaShader.Community;

namespace YotsubaShader.Hub.Forum;

/// <summary>
/// The forum when no community server is configured: nothing to read and nothing to write. It exists so the Hub never
/// shows invented posts, members or counts to a real user.
/// </summary>
internal sealed class UnavailableForum : IForumSource
{
    private const string Message = "The forum is not connected yet.";

    public Task<ForumInfo> InfoAsync(CancellationToken ct = default) =>
        Task.FromResult(new ForumInfo("", "", 0, 0, Live: false, CanReact: false, Message, []));

    public Task<IReadOnlyList<ThreadSummary>> ListAsync(string? tag, string? query, CancellationToken ct = default) =>
        Task.FromResult<IReadOnlyList<ThreadSummary>>([]);

    public Task<ThreadDetail?> GetAsync(string id, CancellationToken ct = default) => Task.FromResult<ThreadDetail?>(null);

    public Task<ThreadDetail> CreateAsync(Author user, string title, string tag, string body, CancellationToken ct = default) => throw Unavailable();
    public Task<Message?> ReplyAsync(Author user, string threadId, string body, CancellationToken ct = default) => throw Unavailable();
    public Task<Message?> ReactAsync(Author user, string threadId, string messageId, string emoji, CancellationToken ct = default) => throw Unavailable();
    public Task<Message?> EditAsync(Author user, string threadId, string messageId, string body, CancellationToken ct = default) => throw Unavailable();
    public Task<bool> DeleteAsync(Author user, string threadId, string messageId, CancellationToken ct = default) => throw Unavailable();
    public Task<Message?> PinAsync(Author user, string threadId, string messageId, bool pinned, CancellationToken ct = default) => throw Unavailable();
    public Task<ThreadDetail?> SolveAsync(Author user, string threadId, bool solved, CancellationToken ct = default) => throw Unavailable();

    private static ForumException Unavailable() => new(Message, 503);
}
