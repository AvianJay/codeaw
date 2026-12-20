#include <flutter/dart_project.h>
#include <flutter/flutter_view_controller.h>
#include <windows.h>

#include "flutter_window.h"
#include "utils.h"

int APIENTRY wWinMain(_In_ HINSTANCE instance, _In_opt_ HINSTANCE prev,
                      _In_ wchar_t *command_line, _In_ int show_command) {
  auto args = GetCommandLineArguments();
  std::vector<std::string> entrypoint;
  if (args.size() == 1 && args.front() == "--bridge-stdin") {
    // Only accept a short, pre-written message on the tray's anonymous pipe.
    // Never put a pairing code in the process command line or environment.
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    char data[4096];
    DWORD size = 0;
    if (GetFileType(input) != FILE_TYPE_PIPE ||
        !PeekNamedPipe(input, nullptr, 0, nullptr, &size, nullptr) ||
        !size || size > sizeof(data) ||
        !ReadFile(input, data, size, &size, nullptr)) {
      return EXIT_FAILURE;
    }
    entrypoint.emplace_back(data, size);
  } else if (::IsDebuggerPresent() && !::AttachConsole(ATTACH_PARENT_PROCESS)) {
    CreateAndAttachConsole();
  }

  // Initialize COM, so that it is available for use in the library and/or
  // plugins.
  ::CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);

  flutter::DartProject project(L"data");

  project.set_dart_entrypoint_arguments(std::move(entrypoint));

  FlutterWindow window(project);
  Win32Window::Point origin(10, 10);
  Win32Window::Size size(1280, 720);
  if (!window.Create(L"codeaw", origin, size)) {
    return EXIT_FAILURE;
  }
  window.SetQuitOnClose(true);

  ::MSG msg;
  while (::GetMessage(&msg, nullptr, 0, 0)) {
    ::TranslateMessage(&msg);
    ::DispatchMessage(&msg);
  }

  ::CoUninitialize();
  return EXIT_SUCCESS;
}
