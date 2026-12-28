using System.Windows;

namespace RokuKit.App;

public partial class App : Application
{
    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        string? initialTab = null;
        for (var i = 0; i < e.Args.Length; i++)
        {
            if (string.Equals(e.Args[i], "--tab", StringComparison.OrdinalIgnoreCase) && i + 1 < e.Args.Length)
            {
                initialTab = e.Args[i + 1];
            }
        }

        var window = new MainWindow(initialTab);
        MainWindow = window;
        window.Show();
    }
}
