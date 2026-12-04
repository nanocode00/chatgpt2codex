!macro NSIS_HOOK_PREINSTALL
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File "$%C2C_INSTALLER_PAYLOAD_DIR%\Install-C2CCli.ps1"
  File "$%C2C_INSTALLER_PAYLOAD_DIR%\windows-cli-commands.ps1"
  File "$%C2C_INSTALLER_PAYLOAD_DIR%\c2c-cli.zip"
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\Install-C2CCli.ps1" -Payload "$PLUGINSDIR\c2c-cli.zip" -ExpectedVersion "${VERSION}"'
  Pop $0
  ${If} $0 == 2
    DetailPrint "기존 C2C CLI를 유지합니다. GUI를 사용하려면 CLI를 호환 버전으로 업데이트하세요."
    IfSilent +2
    MessageBox MB_OK|MB_ICONINFORMATION "기존 C2C CLI를 유지합니다. GUI에 연결하려면 CLI를 호환 버전으로 업데이트하세요."
  ${ElseIf} $0 != "0"
    SetErrorLevel 1
    Abort "C2C CLI 설치를 완료하지 못했습니다."
  ${EndIf}
  SetOutPath "$INSTDIR"
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ChatGPT To Codex Desktop"
  StrCmp $0 '"$INSTDIR\chatgpt2codex-desktop.exe"' 0 +2
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ChatGPT To Codex Desktop"
!macroend
