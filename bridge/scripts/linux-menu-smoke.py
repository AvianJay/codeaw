"""GTK smoke with no real bridge, session data, browser, or panel required."""
from pathlib import Path
import runpy
import socket
import tempfile
import threading

module = runpy.run_path(str(Path(__file__).resolve().parents[1] / "src/assets/codeaw-menu.py"))
Gtk, GLib, Desktop = (module[k] for k in ("Gtk", "GLib", "Desktop"))
# No AppIndicator library or panel: actions must still be reachable.
Desktop.__init__.__globals__["Indicator"] = None
with tempfile.TemporaryDirectory() as directory, socket.socket(socket.AF_UNIX) as server:
    address = str(Path(directory) / "control.sock")
    server.bind(address)
    server.listen()
    mock = Path(directory) / "mock-client"
    mock.write_text("""#!/usr/bin/python3
import os,sys
assert len(sys.argv) == 1 and os.environ['CODEAW_DESKTOP_STDIN'] == '1'
assert sys.stdin.read() == 'fixture-only'
""")
    mock.chmod(0o700)
    desktop = Desktop(address, mock)
    desktop.start_client({"url": "fixture-only"})
    assert desktop.child.wait(timeout=5) == 0
    release = threading.Event()

    def serve():
        connection, _ = server.accept()
        with connection:
            assert b"trayPoll" in connection.recv(1024)
            release.wait(4)
            connection.sendall(b'{"ok":true,"result":{"state":"running","clients":1,"port":1234}}\n')

    worker = threading.Thread(target=serve, daemon=True)
    worker.start()
    desktop.poll()
    desktop.poll()
    assert len(desktop.busy) == 1
    desktop.fallback()
    assert desktop.window.get_visible()
    labels = [item.get_label() for item in desktop.menu.get_children()]
    buttons = [item.get_label() for item in desktop.window.get_child().get_children() if isinstance(item, Gtk.Button)]
    assert labels[1:] == buttons and "設定…" in buttons and "配對手機…" in buttons
    assert buttons[:2] == ["開啟 App", "開啟網頁版"]
    release.set()

    def check():
        if desktop.busy:
            return True
        Gtk.main_quit()
        return False

    GLib.timeout_add(25, check)
    GLib.timeout_add(5000, Gtk.main_quit)
    Gtk.main()
    assert desktop.status.get_text().endswith(":1234")
    assert desktop.status.get_text() == desktop.line.get_label()
    desktop.window.destroy()
    print("GTK fallback, menu actions and nonblocking IPC passed.")
