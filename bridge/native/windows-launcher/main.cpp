// Launch codeaw's background processes directly, without a system-process broker.
#include "win32.h"
#include <filesystem>

namespace {
void write(HANDLE handle, const std::string& text) {
  DWORD written;
  if (handle && handle != INVALID_HANDLE_VALUE) WriteFile(handle, text.data(), static_cast<DWORD>(text.size()), &written, nullptr);
}

int fail(const char* stage, DWORD code, HANDLE log = INVALID_HANDLE_VALUE) {
  // Fixed operation names and numeric codes only; never reproduce arguments or env.
  write(log, "[launcher] " + std::string(stage) + " failed (Windows error " + std::to_string(code) + ").\r\n");
  write(GetStdHandle(STD_OUTPUT_HANDLE), "{\"error\":\"" + std::string(stage) + "\",\"code\":" + std::to_string(code) + "}\n");
  return 1;
}

int launch(int argc, wchar_t** argv, bool shortcut = false) {
  // --launch <working directory> <log file> <absolute executable> [arguments...]
  if (argc < 5 || std::wstring(argv[1]) != L"--launch") return fail("arguments", ERROR_INVALID_PARAMETER);
  const std::wstring executable = argv[4];
  if (!(executable.size() > 2 && executable[1] == L':' && (executable[2] == L'\\' || executable[2] == L'/')) &&
      executable.rfind(L"\\\\", 0) != 0) return fail("executable_path", ERROR_BAD_PATHNAME);

  SECURITY_ATTRIBUTES security{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
  Handle log(CreateFileW(argv[3], FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
    &security, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr));
  if (log.value == INVALID_HANDLE_VALUE) return fail("open_log", GetLastError());
  Handle input(CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &security, OPEN_EXISTING, 0, nullptr));
  if (input.value == INVALID_HANDLE_VALUE) return fail("open_stdin", GetLastError(), log.value);

  SIZE_T size = 0;
  InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
  std::vector<unsigned char> storage(size);
  auto attributes = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
  if (!InitializeProcThreadAttributeList(attributes, 1, 0, &size)) return fail("initialize_handles", GetLastError(), log.value);
  struct Attributes { LPPROC_THREAD_ATTRIBUTE_LIST value; ~Attributes() { DeleteProcThreadAttributeList(value); } } cleanup{attributes};
  HANDLE handles[] = {input.value, log.value};
  if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, sizeof(handles), nullptr, nullptr)) {
    return fail("inherit_handles", GetLastError(), log.value);
  }

  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
  startup.StartupInfo.wShowWindow = SW_HIDE;
  startup.StartupInfo.hStdInput = input.value;
  startup.StartupInfo.hStdOutput = startup.StartupInfo.hStdError = log.value;
  startup.lpAttributeList = attributes;
  std::wstring command;
  for (int i = 4; i < argc; ++i) { if (i != 4) command += L' '; command += quote(argv[i]); }
  PROCESS_INFORMATION child{};
  // Request independent lifetime using the documented job flags. If Windows
  // refuses, report the error instead of falling back to a system-process broker.
  if (!CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, TRUE,
      EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB,
      nullptr, argv[2], &startup.StartupInfo, &child)) return fail("create_process", GetLastError(), log.value);
  Handle process(child.hProcess), thread(child.hThread);
  if (shortcut) {
    // Wait only for the short-lived CLI, not the bridge or tray.
    DWORD code = 1;
    if (WaitForSingleObject(process.value, INFINITE) == WAIT_OBJECT_0) GetExitCodeProcess(process.value, &code);
    return code == 0 ? 0 : 1;
  }
  write(GetStdHandle(STD_OUTPUT_HANDLE), "{\"pid\":" + std::to_string(child.dwProcessId) + "}\n");
  return 0;
}

// Explorer shortcuts enter a GUI-subsystem executable, never a console host.
int openPage(const std::wstring& page, const wchar_t* config) {
  if (page != L"tray" && page != L"pair" && page != L"settings") return fail("page", ERROR_INVALID_PARAMETER);
  wchar_t module[32768], directory[32768];
  DWORD count = GetModuleFileNameW(nullptr, module, ARRAYSIZE(module));
  if (!count || count >= ARRAYSIZE(module)) return 1;
  const auto bridge = std::filesystem::path(module).parent_path() / L"codeaw-bridge.exe";
  std::filesystem::path file;
  if (config) {
    file = std::filesystem::absolute(config);
  } else {
    count = GetEnvironmentVariableW(L"CODEAW_HOME", directory, ARRAYSIZE(directory));
    const bool custom = count != 0;
    if (!custom) count = GetEnvironmentVariableW(L"USERPROFILE", directory, ARRAYSIZE(directory));
    if (!count || count >= ARRAYSIZE(directory)) return 1;
    file = std::filesystem::absolute(directory);
    if (!custom) file /= L".codeaw";
    file /= L"config.yaml";
  }
  const auto home = file.parent_path();
  std::filesystem::create_directories(home);
  std::vector<std::wstring> args{module, L"--launch", home.wstring(), (home / L"desktop-launch.log").wstring(),
    bridge.wstring(), page};
  if (page == L"pair") args.emplace_back(L"--window");
  args.emplace_back(L"--config");
  args.emplace_back(file.wstring());
  std::vector<wchar_t*> pointers;
  for (auto& arg : args) pointers.push_back(arg.data());
  return launch(static_cast<int>(pointers.size()), pointers.data(), true);
}
}

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
  SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32 | LOAD_LIBRARY_SEARCH_APPLICATION_DIR);
  int argc = 0;
  auto argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  if (!argv) return fail("arguments", GetLastError());
  int result;
  const bool shortcut = argc == 1 ||
    ((argc == 3 || (argc == 5 && lstrcmpW(argv[3], L"--config") == 0)) && lstrcmpW(argv[1], L"--open") == 0);
  try { result = shortcut ? openPage(argc == 1 ? L"tray" : argv[2], argc == 5 ? argv[4] : nullptr) : launch(argc, argv); }
  catch (...) { result = fail("launcher", ERROR_UNHANDLED_EXCEPTION); }
  if (shortcut && result) MessageBoxW(nullptr, L"無法啟動 codeaw bridge，請查看設定目錄中的 desktop-launch.log。",
                                     L"codeaw bridge", MB_OK | MB_ICONERROR);
  LocalFree(argv);
  return result;
}
