using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Runtime.CompilerServices;
using System.Windows;
using RokuKit.Core;

namespace RokuKit.App;

/// <summary>A row of the inspector. It is updated in place, so what is open and selected stays that way while the scene changes.</summary>
public sealed class SceneTreeItem : INotifyPropertyChanged
{
    private SimTreeNode _node;
    private bool _isExpanded;
    private bool _isSelected;

    public SceneTreeItem(SimTreeNode node, SceneTreeItem? parent, int depth)
    {
        _node = node;
        Parent = parent;
        Depth = depth;
        _isExpanded = depth < 2;
        Fill(node);
    }

    public event PropertyChangedEventHandler? PropertyChanged;

    public SceneTreeItem? Parent { get; }
    private int Depth { get; }
    public SimTreeNode Node => _node;
    public ObservableCollection<SceneTreeItem> Children { get; } = [];

    public string Type => _node.Type;
    public string IdLabel => _node.Id.Length > 0 ? $" #{_node.Id}" : string.Empty;
    public string TextLabel => _node.Text.Length > 0 ? $"  \"{Short(_node.Text)}\"" : _node.Uri.Length > 0 ? $"  {Short(_node.Uri[(_node.Uri.LastIndexOf('/') + 1)..])}" : string.Empty;
    public double Strength => _node.Visible ? 1 : 0.45;
    public Visibility FocusMark => _node.Focused ? Visibility.Visible : Visibility.Collapsed;

    public bool IsExpanded
    {
        get => _isExpanded;
        set => Set(ref _isExpanded, value);
    }

    public bool IsSelected
    {
        get => _isSelected;
        set => Set(ref _isSelected, value);
    }

    /// <summary>False when it, or anything it lies in, is switched off.</summary>
    public bool IsShown => _node.Visible && (Parent?.IsShown ?? true);

    /// <summary>What a screen reader says.</summary>
    public override string ToString() => $"{Type}{IdLabel}{TextLabel}";

    public static bool SameNode(SimTreeNode a, SimTreeNode b) => a.Type == b.Type && a.Id == b.Id;

    public void Update(SimTreeNode node)
    {
        var old = _node;
        _node = node;
        if (old.Text != node.Text || old.Uri != node.Uri) Changed(nameof(TextLabel));
        if (old.Visible != node.Visible) Changed(nameof(Strength));
        if (old.Focused != node.Focused) Changed(nameof(FocusMark));
        Fill(node);
    }

    private void Fill(SimTreeNode node)
    {
        for (var i = 0; i < node.Children.Count; i++)
        {
            var child = node.Children[i];
            if (i < Children.Count && SameNode(Children[i].Node, child)) Children[i].Update(child);
            else if (i < Children.Count) Children[i] = new SceneTreeItem(child, this, Depth + 1);
            else Children.Add(new SceneTreeItem(child, this, Depth + 1));
        }
        while (Children.Count > node.Children.Count) Children.RemoveAt(Children.Count - 1);
    }

    public SceneTreeItem? FindFocused()
        => _node.Focused ? this : Children.Select(c => c.FindFocused()).FirstOrDefault(c => c is not null);

    /// <summary>Selects this row and opens everything above it.</summary>
    public void Reveal()
    {
        for (var p = Parent; p is not null; p = p.Parent) p.IsExpanded = true;
        IsSelected = true;
    }

    public string Describe()
    {
        var lines = new List<string> { $"{_node.Type}{IdLabel}" };
        if (_node.Bounds is { } b) lines.Add($"bounds  x {b.X:0.#}  y {b.Y:0.#}  w {b.Width:0.#}  h {b.Height:0.#}");
        if (_node.Text.Length > 0) lines.Add($"text    {_node.Text}");
        if (_node.Uri.Length > 0) lines.Add($"uri     {_node.Uri}");
        if (_node.State.Length > 0) lines.Add($"state   {_node.State}");
        if (!_node.Visible) lines.Add("visible false");
        else if (!IsShown) lines.Add("not on the screen: a node above it has visible false");
        if (_node.Opacity < 1) lines.Add($"opacity {_node.Opacity:0.##}");
        if (_node.Focused) lines.Add("has the remote focus");
        var total = _node.Children.Count + _node.MoreChildren;
        if (total > 0) lines.Add($"{total} {(total == 1 ? "child" : "children")}{(_node.MoreChildren > 0 ? $", {_node.MoreChildren} not shown" : string.Empty)}");
        return string.Join(Environment.NewLine, lines);
    }

    private static string Short(string text)
    {
        var line = text.ReplaceLineEndings(" ");
        return line.Length > 40 ? $"{line[..39]}…" : line;
    }

    private void Set(ref bool field, bool value, [CallerMemberName] string? name = null)
    {
        if (field == value) return;
        field = value;
        Changed(name);
    }

    private void Changed(string? name) => PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(name));
}
