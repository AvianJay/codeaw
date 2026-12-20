"""Optional Linux desktop companion. The bridge itself has no GTK dependency."""
import argparse
import base64
import fcntl
import json
import os
from pathlib import Path
import socket
import subprocess
import threading

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("GdkPixbuf", "2.0")
from gi.repository import GdkPixbuf, Gio, GLib, Gtk

try:
    gi.require_version("AyatanaAppIndicator3", "0.1")
    from gi.repository import AyatanaAppIndicator3 as Indicator
except (ValueError, ImportError):
    Indicator = None


def control(address, command, fields):
    with socket.socket(socket.AF_UNIX) as pipe:
        pipe.settimeout(16)
        pipe.connect(address)
        pipe.sendall(json.dumps(dict(fields, command=command)).encode() + b"\n")
        with pipe.makefile("rb") as stream:
            response = json.loads(stream.readline(4 * 1024 * 1024))
    if not response.get("ok"):
        raise ValueError(response.get("error", "Bridge 無法完成要求"))
    return response.get("result")


class Desktop:
    def __init__(self, address, client=None):
        self.address = address
        self.client = client
        self.child = None
        self.busy = set()
        self.failures = 0
        self.connected = False
        self.indicator = None
        self.window = Gtk.Window(title="codeaw bridge")
        self.window.connect("delete-event", self.close_window)
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8, margin=16)
        self.window.add(box)
        self.status = Gtk.Label(label="Bridge 啟動中…")
        box.add(self.status)
        self.menu = Gtk.Menu()
        self.line = Gtk.MenuItem(label=self.status.get_text(), sensitive=False)
        self.menu.append(self.line)
        self.pages = {
            "pair": lambda: self.request("pair", self.pair),
            "settings": lambda: self.request("settings", self.settings),
            "devices": lambda: self.request("devices", self.devices),
            "agents": lambda: self.request("agentCatalog", self.agents),
            "updates": lambda: self.request("checkUpdate", self.update),
        }
        actions = []
        if self.client:
            actions.append(("開啟 App", self.launch))
        actions.extend([
            ("開啟網頁版", lambda: self.request("app", self.open_app)),
            ("配對手機…", self.pages["pair"]), ("設定…", self.pages["settings"]),
            ("已配對裝置…", self.pages["devices"]), ("安裝 ACP agent…", self.pages["agents"]),
            ("檢查更新…", self.pages["updates"]),
            ("重新啟動 bridge", lambda: self.confirm("重新啟動", "restart")),
            ("關閉選單（繼續背景運行）", Gtk.main_quit),
            ("停止 bridge 並退出", lambda: self.confirm("停止", "stop")),
        ])
        # One action list for both the indicator and an ordinary GTK window.
        for label, action in actions:
            item = Gtk.MenuItem(label=label)
            item.connect("activate", lambda _, run=action: run())
            self.menu.append(item)
            button = Gtk.Button(label=label)
            button.connect("clicked", lambda _, run=action: run())
            box.add(button)
        self.menu.show_all()
        if Indicator:
            self.indicator = Indicator.Indicator.new(
                "codeaw-" + Path(address).parent.name, "utilities-terminal",
                Indicator.IndicatorCategory.APPLICATION_STATUS)
            self.indicator.connect("connection-changed", self.connection_changed)
            self.indicator.set_menu(self.menu)
            self.indicator.set_status(Indicator.IndicatorStatus.ACTIVE)
        GLib.timeout_add(800, self.fallback)

    def connection_changed(self, _, connected):
        self.connected = connected
        if not connected:
            GLib.timeout_add(800, self.fallback)

    def fallback(self):
        # No desktop-name guessing. A watcher may disappear on a panel restart.
        if not self.connected:
            self.window.show_all()
        return False

    def close_window(self, *_):
        if self.connected:
            self.window.hide()
        else:
            Gtk.main_quit()
        return True

    def request(self, command, callback=None, **fields):
        if command in self.busy:
            return
        self.busy.add(command)

        def work():
            try:
                result = control(self.address, command, fields)
            except (OSError, ValueError, UnicodeError):
                GLib.idle_add(finish, None, True)
            else:
                GLib.idle_add(finish, result, False)

        def finish(result, failed):
            self.busy.discard(command)
            if failed and command == "trayPoll":
                self.failures += 1
                if self.failures >= 3:
                    Gtk.main_quit()
            elif failed:
                self.message("操作失敗，請檢查 bridge 狀態與設定。")
            elif callback:
                callback(result)
            return False

        threading.Thread(target=work, daemon=True).start()

    def poll(self):
        self.request("trayPoll", self.refresh)
        return True

    def refresh(self, status):
        self.failures = 0
        text = f"Bridge {status['state']} · {status['clients']} 台連線 · :{status.get('port', '–')}"
        self.status.set_text(text)
        self.line.set_label(text)
        if status.get("page") in self.pages:
            self.pages[status["page"]]()
        if status.get("notice"):
            message = status["notice"]["message"]
            name = "org.freedesktop.Notifications"
            try:
                bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
                data = GLib.Variant("(susssasa{sv}i)", ("codeaw", 0, "utilities-terminal", "codeaw", message, [], {}, -1))
                bus.call(name, "/org/freedesktop/Notifications", name, "Notify", data, None,
                         Gio.DBusCallFlags.NONE, 2000, None, None)
            except GLib.Error:
                pass  # No notification daemon in this session.

    def message(self, text, confirm=False):
        dialog = Gtk.MessageDialog(text=text, title="codeaw bridge",
            buttons=Gtk.ButtonsType.OK_CANCEL if confirm else Gtk.ButtonsType.OK)
        dialog.get_message_area().get_children()[0].set_selectable(True)
        ok = dialog.run() == Gtk.ResponseType.OK
        dialog.destroy()
        return ok

    def confirm(self, label, command, **fields):
        if self.message(f"{label} bridge？正在執行的回合將中止。", True):
            self.request(command, **fields)

    def open_app(self, result):
        try:
            Gio.AppInfo.launch_default_for_uri(result["url"], None)
        except GLib.Error:
            self.message("無法開啟預設瀏覽器。")

    def launch(self):
        if self.child and self.child.poll() is None:
            # Present the existing GtkApplication rather than booting a new
            # engine or generating another one-time code.
            try:
                bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
                bus.call("tw.codeaw.Desktop", "/tw/codeaw/Desktop",
                         "org.freedesktop.Application", "Activate", GLib.Variant("(a{sv})", ({},)),
                         None, Gio.DBusCallFlags.NO_AUTO_START, 2000, None, None)
            except GLib.Error:
                self.message("桌面 App 已在執行，請從工作列切換到該視窗。")
            return
        self.request("desktopApp", self.start_client)

    def start_client(self, result):
        try:
            self.child = subprocess.Popen(
                [self.client], cwd=self.client.parent, stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                env=dict(os.environ, CODEAW_DESKTOP_STDIN="1"))
            with self.child.stdin as pipe:
                pipe.write(result["url"].encode("utf-8"))
        except OSError:
            self.message("無法啟動桌面 App，請檢查 client 目錄或選擇「開啟網頁版」。")

    def pair(self, result):
        dialog = Gtk.MessageDialog(title="配對手機", text="用 codeaw App 掃描，配對碼有效 5 分鐘。", buttons=Gtk.ButtonsType.CLOSE)
        loader = GdkPixbuf.PixbufLoader.new_with_type("png")
        loader.write(base64.b64decode(result["qr"].split(",", 1)[1]))
        loader.close()
        box = dialog.get_content_area()
        box.add(Gtk.Image.new_from_pixbuf(loader.get_pixbuf()))
        box.add(Gtk.Label(label=result["code"] + "\n" + result["urls"][0], selectable=True))
        dialog.show_all()
        dialog.run()
        dialog.destroy()

    def settings(self, config):
        dialog = Gtk.Dialog(title="Bridge 設定")
        dialog.add_buttons("取消", Gtk.ResponseType.CANCEL, "儲存並重新啟動", Gtk.ResponseType.OK)
        box = dialog.get_content_area()
        box.set_border_width(16)
        controls = {}
        for field, label, low, high in [
            ("port", "連接埠（0 自動分配）", 0, 65535),
            ("idleSessionCloseMinutes", "閒置對話釋放時間（分鐘）", 1, 10080),
            ("idleAgentStopMinutes", "閒置 agent 停止時間（分鐘）", 1, 10080),
        ]:
            box.add(Gtk.Label(label=label))
            controls[field] = Gtk.SpinButton.new_with_range(low, high, 1)
            controls[field].set_value(config[field])
            box.add(controls[field])
        box.add(Gtk.Label(label="工作目錄（每行一個完整路徑）"))
        folders = Gtk.TextView()
        buffer = folders.get_buffer()
        buffer.set_text("\n".join(config["workspaces"]))
        scroll = Gtk.ScrolledWindow(min_content_width=420, min_content_height=140)
        scroll.add(folders)
        box.add(scroll)
        dialog.show_all()
        if dialog.run() == Gtk.ResponseType.OK:
            values = {key: control.get_value_as_int() for key, control in controls.items()}
            values["workspaces"] = [s.strip() for s in buffer.get_text(*buffer.get_bounds(), True).splitlines() if s.strip()]
            values["agents"] = {}
            self.confirm("儲存設定並重新啟動", "saveSettings", settings=values)
        dialog.destroy()

    def devices(self, devices):
        self.message("\n".join(device["name"] for device in devices) or "尚無已配對裝置")

    def agents(self, catalog):
        dialog = Gtk.Dialog(title="安裝 ACP agent")
        dialog.add_buttons("取消", Gtk.ResponseType.CANCEL, "安裝／更新", Gtk.ResponseType.OK)
        picker = Gtk.ComboBoxText()
        for agent in catalog:
            if agent["supported"]:
                picker.append(agent["id"], agent["name"] + " · " + agent["version"])
        picker.set_active(0)
        dialog.get_content_area().add(picker)
        dialog.show_all()
        if dialog.run() == Gtk.ResponseType.OK and picker.get_active_id():
            self.request("installAgent", self.install_progress, id=picker.get_active_id())
        dialog.destroy()

    def install_progress(self, status):
        if status["state"] == "installing":
            GLib.timeout_add(1500, lambda: self.request("installerStatus", self.install_progress))
        else:
            self.message(status["message"])

    def update(self, status):
        if status["state"] == "checking":
            GLib.timeout_add(1500, lambda: self.request("updaterStatus", self.update))
        else:
            self.message(status["message"])


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--socket", required=True)
    parser.add_argument("--ready", required=True, type=Path)
    parser.add_argument("--client", type=Path)
    args = parser.parse_args()
    if not Gtk.init_check([])[0]:
        raise SystemExit("No graphical session")
    with open(args.socket + ".tray.lock", "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            args.ready.touch()
            return
        desktop = Desktop(args.socket, args.client)
        GLib.timeout_add(2000, desktop.poll)
        desktop.poll()
        args.ready.touch()
        Gtk.main()


if __name__ == "__main__":
    main()
