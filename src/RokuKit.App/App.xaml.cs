using System.Threading.Tasks;
using System.Windows;
using System.Windows.Threading;

namespace RokuKit.App;

public partial class App : Application
{
    protected override void OnStartup(StartupEventArgs e)
    {
        // Last-chance guards: an unexpected exception in any async void handler must never crash the Studio
        // (child CLI processes are additionally bound to a kill-on-close Job Object, so none are orphaned).
        DispatcherUnhandledException += OnDispatcherUnhandledException;
        TaskScheduler.UnobservedTaskException += (_, args) => args.SetObserved();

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

    private void OnDispatcherUnhandledException(object sender, DispatcherUnhandledExceptionEventArgs e)
    {
        e.Handled = true;
        if (MainWindow is MainWindow main)
        {
            main.ReportUnhandledError(e.Exception);
        }
    }
}
