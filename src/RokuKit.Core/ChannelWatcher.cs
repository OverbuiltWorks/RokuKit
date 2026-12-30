namespace RokuKit.Core;

/// <summary>Says once when files of a channel changed, after the editor has finished writing them.</summary>
public sealed class ChannelWatcher : IDisposable
{
    private static readonly string[] IgnoredFolders = ["dist", "out", "node_modules", ".git", ".vs", ".vscode", ".idea", "bin", "obj"];

    private readonly FileSystemWatcher _watcher;
    private readonly Timer _timer;
    private readonly TimeSpan _quiet;
    private readonly string _root;
    private readonly Lock _lock = new();
    private readonly SortedSet<string> _changed = new(StringComparer.OrdinalIgnoreCase);
    private bool _disposed;

    /// <summary>Raised on a background thread with the changed files, relative to the channel folder.</summary>
    public event Action<IReadOnlyList<string>>? Changed;

    public ChannelWatcher(string projectDir, TimeSpan? quietPeriod = null)
    {
        _root = Path.GetFullPath(projectDir);
        _quiet = quietPeriod ?? TimeSpan.FromMilliseconds(300);
        _timer = new Timer(_ => Fire());
        _watcher = new FileSystemWatcher(_root)
        {
            IncludeSubdirectories = true,
            NotifyFilter = NotifyFilters.FileName | NotifyFilters.DirectoryName | NotifyFilters.LastWrite | NotifyFilters.Size,
            InternalBufferSize = 64 * 1024,
        };
        _watcher.Changed += (_, e) => Note(e.FullPath);
        _watcher.Created += (_, e) => Note(e.FullPath);
        _watcher.Deleted += (_, e) => Note(e.FullPath);
        _watcher.Renamed += (_, e) => Note(e.FullPath);
        // Too many changes at once, such as a branch switch: something changed, whatever it was.
        _watcher.Error += (_, _) => Add("(many files)");
        _watcher.EnableRaisingEvents = true;
    }

    /// <summary>Only files that end up in the channel count, not build output or an editor's temporary files.</summary>
    public static bool IsChannelFile(string relativePath)
    {
        var parts = relativePath.Split(['\\', '/'], StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length == 0 || parts[..^1].Any(p => IgnoredFolders.Contains(p, StringComparer.OrdinalIgnoreCase)))
        {
            return false;
        }
        var name = parts[^1];
        return !name.StartsWith(".#", StringComparison.Ordinal)
            && !name.StartsWith('~')
            && !name.EndsWith('~')
            && Path.GetExtension(name).ToLowerInvariant() is not (".tmp" or ".swp" or ".swx" or ".bak" or ".zip" or ".pkg" or ".log")
            && !(parts.Length == 1 && IgnoredFolders.Contains(name, StringComparer.OrdinalIgnoreCase));
    }

    private void Note(string fullPath)
    {
        var relative = Path.GetRelativePath(_root, fullPath);
        // A folder reports a change whenever a file inside it does.
        if (IsChannelFile(relative) && !Directory.Exists(fullPath))
        {
            Add(relative);
        }
    }

    private void Add(string what)
    {
        lock (_lock)
        {
            if (_disposed) return;
            _changed.Add(what);
            _timer.Change(_quiet, Timeout.InfiniteTimeSpan);
        }
    }

    private void Fire()
    {
        string[] files;
        lock (_lock)
        {
            if (_disposed || _changed.Count == 0) return;
            files = [.. _changed];
            _changed.Clear();
        }
        Changed?.Invoke(files);
    }

    public void Dispose()
    {
        lock (_lock)
        {
            _disposed = true;
        }
        _watcher.Dispose();
        _timer.Dispose();
    }
}
