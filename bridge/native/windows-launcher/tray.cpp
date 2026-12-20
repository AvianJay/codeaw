// The tray belongs to the interactive Windows session, not the bridge (which
// may be a service). No script host, Flutter engine or browser runs at idle.
#include "win32.h"
#include <filesystem>
#include <memory>
#include <mutex>
#include <thread>
#include <map>
#include <nlohmann/json.hpp>

namespace {
using Json = nlohmann::json;
using Path = std::filesystem::path;
constexpr UINT IconEvent = WM_APP + 1, Reply = WM_APP + 2;
enum Command { Poll = 1, Startup, Toggle, App, Pair, Settings, Devices, Agents, Updates, Log, Restart, Quit, Stop };
const std::map<Command, std::wstring> pages{
  {Pair, L"pair"}, {Settings, L"settings"}, {Devices, L"devices"}, {Agents, L"agents"}, {Updates, L"updates"}
};

std::wstring wide(const std::string& text) {
  const int n = MultiByteToWideChar(CP_UTF8, 0, text.c_str(), -1, nullptr, 0);
  std::wstring result(n, L'\0');
  if (n) { MultiByteToWideChar(CP_UTF8, 0, text.c_str(), -1, result.data(), n); result.pop_back(); }
  return result;
}

// Each request owns its connection. Neither connection establishment nor
// reading a slow bridge response can block the shell callback.
Json control(const std::wstring& name, const Json& request) {
  const std::wstring address = L"\\\\.\\pipe\\" + name;
  if (!WaitNamedPipeW(address.c_str(), 1500)) return {};
  Handle pipe(CreateFileW(address.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr,
    OPEN_EXISTING, FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, nullptr));
  if (pipe.value == INVALID_HANDLE_VALUE) return {};
  // Exactly one operation in flight per handle. Bound a wedged server too,
  // not just a missing pipe, so a future poll can recover.
  const auto deadline = GetTickCount64() + 15000;
  auto transfer = [&](void* buffer, DWORD length, bool writing) -> DWORD {
    OVERLAPPED op{};
    DWORD count = 0;
    const auto now = GetTickCount64();
    if (now >= deadline) return 0;
    const BOOL done = writing ? WriteFile(pipe.value, buffer, length, &count, &op)
                              : ReadFile(pipe.value, buffer, length, &count, &op);
    if (done) return count;
    if (GetLastError() != ERROR_IO_PENDING) return 0;
    if (GetOverlappedResultEx(pipe.value, &op, &count, static_cast<DWORD>(deadline - now), FALSE)) return count;
    CancelIoEx(pipe.value, &op);
    GetOverlappedResult(pipe.value, &op, &count, TRUE);
    return 0;
  };
  auto data = request.dump() + "\n";
  if (transfer(data.data(), static_cast<DWORD>(data.size()), true) != data.size()) return {};
  std::string response;
  char buffer[4096];
  while (response.size() < 256 * 1024) {
    const auto count = transfer(buffer, sizeof(buffer), false);
    if (!count) break;
    response.append(buffer, count);
    if (response.back() == '\n') return Json::parse(response);
  }
  return {};
}

void error(const std::wstring& text) {
  MessageBoxW(nullptr, text.c_str(), L"codeaw bridge", MB_OK | MB_ICONERROR);
}

struct Child {
  Handle process{nullptr};
  bool activate() {
    if (!process.value || WaitForSingleObject(process.value, 0) != WAIT_TIMEOUT) return false;
    EnumWindows([](HWND hwnd, LPARAM pid) -> BOOL {
      DWORD owner = 0;
      GetWindowThreadProcessId(hwnd, &owner);
      if (owner != static_cast<DWORD>(pid) || !IsWindowVisible(hwnd) || GetWindow(hwnd, GW_OWNER)) return TRUE;
      if (IsIconic(hwnd)) ShowWindowAsync(hwnd, SW_RESTORE);
      SetForegroundWindow(hwnd);
      return FALSE;
    }, GetProcessId(process.value));
    return true;
  }

  // The only inheritable handles are a pre-filled anonymous pipe and NUL.
  // Nothing sensitive is ever passed to a shell, OS argv or a temporary file.
  bool start(const Path& exe, const std::wstring& args, const std::string& input = {}) {
    std::wstring command = quote(exe.wstring()) + L" " + args;
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    SECURITY_ATTRIBUTES sa{sizeof(sa), nullptr, TRUE};
    Handle read(nullptr), write(nullptr), output(nullptr);
    if (!input.empty()) {
      if (input.size() > 4096 || !CreatePipe(&read.value, &write.value, &sa, 4096) ||
          !SetHandleInformation(write.value, HANDLE_FLAG_INHERIT, 0)) return false;
      DWORD written;
      if (!WriteFile(write.value, input.data(), static_cast<DWORD>(input.size()), &written, nullptr) ||
          written != input.size()) return false;
      output.value = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, 0, nullptr);
      if (output.value == INVALID_HANDLE_VALUE) return false;
      startup.dwFlags = STARTF_USESTDHANDLES;
      startup.hStdInput = read.value;
      startup.hStdOutput = startup.hStdError = output.value;
    }
    PROCESS_INFORMATION child{};
    if (!CreateProcessW(exe.c_str(), command.data(), nullptr, nullptr, !input.empty(), CREATE_NO_WINDOW,
                        nullptr, exe.parent_path().c_str(), &startup, &child)) return false;
    CloseHandle(child.hThread);
    if (process.value) CloseHandle(process.value);
    process.value = child.hProcess;
    return true;
  }
};

struct Tray {
  // Window messages are only wakeups. Never trust pointers from a WM_APP
  // message; a different process on the same desktop can send one too.
  struct Replies {
    std::mutex lock;
    std::map<Command, Json> results;
  };
  std::shared_ptr<Replies> replies = std::make_shared<Replies>();
  std::wstring pipe, icon;
  Path script, client;
  NOTIFYICONDATAW nid{};
  UINT taskbarCreated = RegisterWindowMessageW(L"TaskbarCreated");
  std::wstring status = L"Bridge 啟動中…";
  std::string notificationSession;
  std::map<Command, Child> children;
  std::map<Command, bool> pending;
  bool startup = false, known = false, menuOpen = false;
  ULONGLONG nextStartupQuery = 0;
  int failures = 0;

  void send(Command id, Json request) {
    if (pending[id]) return;
    pending[id] = true;
    std::thread([name = pipe, hwnd = nid.hWnd, id, inbox = replies, request = std::move(request)] {
      Json reply;
      try { reply = control(name, request); } catch (...) { /* disconnected or malformed response */ }
      std::lock_guard<std::mutex> guard(inbox->lock);
      inbox->results.emplace(id, std::move(reply));
      PostMessageW(hwnd, Reply, 0, 0);
    }).detach();
  }

  void dialog(Command id) {
    if (children[id].activate()) return;
    wchar_t system[MAX_PATH];
    if (!GetSystemDirectoryW(system, MAX_PATH) || !children[id].start(
        Path(system) / L"WindowsPowerShell\\v1.0\\powershell.exe",
        L"-NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File " + quote(script.wstring()) +
        L" -PipeName " + quote(pipe) + L" -IconPath " + quote(icon) + L" -Page " + pages.at(id))) {
      error(L"無法開啟視窗，請檢查 Windows PowerShell。");
    }
  }

  void app(const std::string& session = {}) {
    if (!children[App].activate()) send(App, {{"command", "desktopApp"}, {"session", session}});
  }

  void received(Command id, const Json& response) {
    pending[id] = false;
    const bool success = response.is_object() && response.value("ok", false);
    if (!success) {
      if (id == Poll) {
        status = L"Bridge 已離線";
        if (++failures >= 3) PostQuitMessage(0);
      } else if (id != Startup) {
        error(response.is_object() ? wide(response.value("error", "Bridge request failed")) : L"無法連接 bridge。");
      }
      return;
    }
    const auto& result = response.at("result");
    if (id == Poll) {
      failures = 0;
      status = L"Bridge " + wide(result.value("state", "")) + L" · " +
        std::to_wstring(result.value("clients", 0)) + L" 台連線 · :" + std::to_wstring(result.value("port", 0));
      if (status != nid.szTip) {
        wcsncpy_s(nid.szTip, status.c_str(), _TRUNCATE);
        Shell_NotifyIconW(NIM_MODIFY, &nid);
      }
      if (result.contains("page")) {
        auto page = wide(result.at("page"));
        for (const auto& [command, name] : pages) if (name == page) dialog(command);
      }
      if (result.contains("notice")) {
        const auto& notice = result.at("notice");
        notificationSession = notice.at("sessionId").get<std::string>();
        NOTIFYICONDATAW balloon = nid;
        balloon.uFlags = NIF_INFO;
        balloon.dwInfoFlags = NIIF_INFO;
        wcscpy_s(balloon.szInfoTitle, L"codeaw");
        wcsncpy_s(balloon.szInfo, wide(notice.at("message")).c_str(), _TRUNCATE);
        Shell_NotifyIconW(NIM_MODIFY, &balloon);
      }
      if (GetTickCount64() >= nextStartupQuery && !pending[Toggle]) {
        nextStartupQuery = GetTickCount64() + 60000;
        send(Startup, {{"command", "autostart"}});
      }
    } else if (id == Startup || id == Toggle) {
      startup = result.at("enabled").get<bool>();
      known = true;
    } else if (id == App) {
      if (!children[App].start(client, L"--bridge-stdin", result.at("url").get<std::string>()))
        error(L"無法啟動 Windows App，請確認已安裝完整的 client 目錄。");
    } else if (id == Stop) PostQuitMessage(0);
  }

  void menu() {
    if (menuOpen) return;
    HMENU popup = CreatePopupMenu();
    if (!popup) return;
    menuOpen = true;
    AppendMenuW(popup, MF_GRAYED, 0, status.c_str());
    AppendMenuW(popup, MF_SEPARATOR, 0, nullptr);
    AppendMenuW(popup, MF_STRING, App, L"開啟 App");
    AppendMenuW(popup, MF_STRING, Pair, L"配對手機…");
    AppendMenuW(popup, MF_STRING, Settings, L"設定…");
    AppendMenuW(popup, MF_STRING, Devices, L"已配對裝置…");
    AppendMenuW(popup, MF_STRING, Agents, L"安裝 ACP agents…");
    AppendMenuW(popup, MF_STRING, Updates, L"Bridge 更新…");
    AppendMenuW(popup, (startup ? MF_CHECKED : 0) | (!known || pending[Toggle] || pending[Startup] ? MF_GRAYED : 0),
                Toggle, L"登入後自動啟動系統匣");
    AppendMenuW(popup, MF_STRING, Log, L"開啟日誌");
    AppendMenuW(popup, MF_STRING, Restart, L"重新啟動 bridge");
    AppendMenuW(popup, MF_SEPARATOR, 0, nullptr);
    AppendMenuW(popup, MF_STRING, Quit, L"關閉系統匣（繼續背景運行）");
    AppendMenuW(popup, MF_STRING, Stop, L"停止 bridge 並退出");
    POINT pt{};
    GetCursorPos(&pt);
    SetForegroundWindow(nid.hWnd);
    const auto choice = static_cast<Command>(TrackPopupMenu(popup, TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_NONOTIFY,
      pt.x, pt.y, 0, nid.hWnd, nullptr));
    // Without this task switch a subsequent menu may immediately disappear.
    PostMessageW(nid.hWnd, WM_NULL, 0, 0);
    DestroyMenu(popup);
    menuOpen = false;
    if (pages.count(choice)) dialog(choice);
    if (choice == App) app();
    if (choice == Toggle) send(Toggle, {{"command", "setAutostart"}, {"enabled", !startup}});
    if (choice == Log) {
      auto log = script.parent_path().parent_path() / L"bridge.log";
      wchar_t system[MAX_PATH];
      if (!GetSystemDirectoryW(system, MAX_PATH) || !children[Log].start(Path(system) / L"notepad.exe", quote(log.wstring())))
        error(L"無法開啟日誌。");
    }
    if (choice == Restart || choice == Stop) {
      if (MessageBoxW(nullptr, choice == Stop ? L"停止 bridge？正在執行的回合將中止。" : L"重新啟動 bridge？正在執行的回合將中止。",
          L"codeaw bridge", MB_OKCANCEL | MB_ICONQUESTION) == IDOK)
        send(choice, {{"command", choice == Stop ? "stop" : "restart"}});
    }
    if (choice == Quit) PostQuitMessage(0);
  }

  LRESULT message(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == taskbarCreated) Shell_NotifyIconW(NIM_ADD, &nid);
    if (msg == WM_TIMER) send(Poll, {{"command", "trayPoll"}});
    if (msg == IconEvent) {
      if (lp == WM_RBUTTONUP || lp == WM_CONTEXTMENU) menu();
      if (lp == WM_LBUTTONDBLCLK) app();
      if (lp == NIN_BALLOONUSERCLICK) app(notificationSession);
    }
    if (msg == Reply) {
      std::map<Command, Json> ready;
      {
        std::lock_guard<std::mutex> guard(replies->lock);
        ready.swap(replies->results);
      }
      for (const auto& [command, reply] : ready) received(command, reply);
    }
    if (msg == WM_CLOSE || msg == WM_ENDSESSION) { PostQuitMessage(0); return 0; }
    return DefWindowProcW(hwnd, msg, wp, lp);
  }
};

LRESULT CALLBACK dispatch(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  auto tray = reinterpret_cast<Tray*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
  if (!tray) return DefWindowProcW(hwnd, msg, wp, lp);
  try { return tray->message(hwnd, msg, wp, lp); }
  catch (...) { return 0; }
}

int run(HINSTANCE instance, wchar_t** argv) {
  Tray tray;
  tray.pipe = argv[1];
  const Path ready(argv[2]);
  tray.icon = argv[3];
  tray.script = argv[4];
  tray.client = argv[5];
  Handle mutex(CreateMutexW(nullptr, FALSE, (L"Local\\" + tray.pipe + L"-tray").c_str()));
  if (!mutex.value) return 1;
  if (WaitForSingleObject(mutex.value, 0) == WAIT_TIMEOUT) {
    Handle ack(CreateFileW(ready.c_str(), GENERIC_WRITE, FILE_SHARE_DELETE, nullptr, CREATE_NEW, 0, nullptr));
    return ack.value == INVALID_HANDLE_VALUE ? 1 : 0;
  }
  WNDCLASSW wc{};
  wc.hInstance = instance;
  wc.lpfnWndProc = dispatch;
  wc.lpszClassName = L"CodeawTray";
  if (!RegisterClassW(&wc)) return 1;
  HWND hwnd = CreateWindowW(wc.lpszClassName, tray.pipe.c_str(), WS_POPUP, 0, 0, 0, 0, nullptr, nullptr, instance, nullptr);
  if (!hwnd) return 1;
  auto& nid = tray.nid;
  nid.cbSize = sizeof(nid);
  nid.hWnd = hwnd;
  nid.uID = 1;
  nid.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
  nid.uCallbackMessage = IconEvent;
  wcscpy_s(nid.szTip, L"codeaw bridge");
  if (Path(tray.icon).extension() == L".ico")
    nid.hIcon = static_cast<HICON>(LoadImageW(nullptr, tray.icon.c_str(), IMAGE_ICON, 0, 0, LR_LOADFROMFILE | LR_DEFAULTSIZE));
  else ExtractIconExW(tray.icon.c_str(), 0, nullptr, &nid.hIcon, 1);
  if (!nid.hIcon) return 1;
  SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(&tray));
  // A scheduled login may run before Explorer. TaskbarCreated re-adds the icon.
  Shell_NotifyIconW(NIM_ADD, &nid);
  if (!SetTimer(hwnd, 1, 2000, nullptr)) return 1;
  PostMessageW(hwnd, WM_TIMER, 1, 0);
  {
    Handle ack(CreateFileW(ready.c_str(), GENERIC_WRITE, FILE_SHARE_DELETE, nullptr, CREATE_NEW, 0, nullptr));
    if (ack.value == INVALID_HANDLE_VALUE) return 1;
  }
  MSG msg;
  while (GetMessageW(&msg, nullptr, 0, 0) > 0) DispatchMessageW(&msg);
  Shell_NotifyIconW(NIM_DELETE, &nid);
  DestroyIcon(nid.hIcon);
  DestroyWindow(hwnd);
  ReleaseMutex(mutex.value);
  return 0;
}
}

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE, PWSTR, int) {
  SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32 | LOAD_LIBRARY_SEARCH_APPLICATION_DIR);
  for (DWORD stream : {STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE})
    SetHandleInformation(GetStdHandle(stream), HANDLE_FLAG_INHERIT, 0);
  int argc = 0;
  auto args = CommandLineToArgvW(GetCommandLineW(), &argc);
  int result = 1;
  try { if (args && argc == 6) result = run(instance, args); } catch (...) {}
  LocalFree(args);
  return result;
}
