; OpenDeployer additions to electron-builder's assisted NSIS installer
; (electron-builder.yml `nsis.include`; R11.1, R11.4, R11.5, R11.7).

; R11.1: always install for the current user, so the "Anyone who uses this
; computer" choice (which needs admin rights) is never offered.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

; Finish page: "Run OpenDeployer" (R11.5, as electron-builder's default page) and
; an opt-in "Create a desktop shortcut" checkbox (R11.4). Silent installs and
; updates skip this page, so an update keeps whatever the user chose before.
!macro customFinishPage
  Function StartApp
    ${if} ${isUpdated}
      StrCpy $1 "--updated"
    ${else}
      StrCpy $1 ""
    ${endif}
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
  FunctionEnd

  Function CreateDesktopShortcut
    CreateShortCut "$DESKTOP\${SHORTCUT_NAME}.lnk" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "$DESKTOP\${SHORTCUT_NAME}.lnk" "${APP_ID}"
    System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
  FunctionEnd

  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
  !define MUI_FINISHPAGE_SHOWREADME
  !define MUI_FINISHPAGE_SHOWREADME_TEXT "Create a desktop shortcut"
  !define MUI_FINISHPAGE_SHOWREADME_FUNCTION "CreateDesktopShortcut"
  !define MUI_FINISHPAGE_SHOWREADME_NOTCHECKED
  !insertmacro MUI_PAGE_FINISH
!macroend

; R11.7: a real uninstall removes the desktop shortcut too. electron-builder
; skips it because createDesktopShortcut is false. Updates (which run the old
; uninstaller with --updated) keep it.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    WinShell::UninstShortcut "$DESKTOP\${SHORTCUT_NAME}.lnk"
    Delete "$DESKTOP\${SHORTCUT_NAME}.lnk"
  ${endIf}
!macroend
