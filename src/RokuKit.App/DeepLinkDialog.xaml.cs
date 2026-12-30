using System.Windows;
using System.Windows.Controls;
using RokuKit.App.Services;

namespace RokuKit.App;

/// <summary>Asks for the contentId and mediaType to test, and whether they come at launch or while the channel runs.</summary>
public partial class DeepLinkDialog : Window
{
    private static readonly string[] CommonMediaTypes = ["movie", "episode", "season", "series", "shortFormVideo", "tvSpecial", "live"];

    public string ContentId => ContentIdBox.Text.Trim();
    public string MediaType => MediaTypeBox.Text.Trim();
    public bool SendWhileRunning => WhileRunning.IsChecked == true;

    /// <param name="canSendWhileRunning">False when nothing runs, or for a Roku, which decides by itself.</param>
    public DeepLinkDialog(string? contentId, string? mediaType, bool canSendWhileRunning, bool forDevice)
    {
        InitializeComponent();
        ContentIdBox.Text = contentId ?? string.Empty;
        MediaTypeBox.Text = string.IsNullOrWhiteSpace(mediaType) ? "movie" : mediaType;
        WhileRunning.IsEnabled = canSendWhileRunning;
        WhileRunning.Opacity = canSendWhileRunning ? 1 : 0.5;
        if (forDevice)
        {
            Title = "Deep Link on the Roku";
            WhenPanel.Visibility = Visibility.Collapsed;
            ContentIdHint.Text = "Opens the sideloaded channel. If it runs already, the link arrives as a roInputEvent.";
        }
        foreach (var type in CommonMediaTypes)
        {
            var chip = new Button { Content = type, Style = (Style)FindResource("SecondaryButtonStyle"), Padding = new Thickness(9, 4, 9, 4), FontSize = 11.5, Margin = new Thickness(0, 0, 6, 6) };
            chip.Click += (_, _) => MediaTypeBox.Text = type;
            MediaTypes.Children.Add(chip);
        }
        SourceInitialized += (_, _) => DwmTitleBar.ApplyObsidianDark(this);
        Loaded += (_, _) =>
        {
            ContentIdBox.Focus();
            ContentIdBox.SelectAll();
        };
        Input_Changed(this, null);
    }

    private void Input_Changed(object sender, TextChangedEventArgs? e)
    {
        if (OkBtn is not null)
        {
            OkBtn.IsEnabled = ContentId.Length > 0 && MediaType.Length > 0;
        }
    }

    private void OkBtn_Click(object sender, RoutedEventArgs e) => DialogResult = true;
}
