!macro customHeader
  ; Provide a compile-time InstallDir (no trailing backslash) so NSIS Browse
  ; automatically appends "\Skyrim RP Launcher" when a player picks e.g. D:\.
  InstallDir "$LOCALAPPDATA\Programs\${PRODUCT_FILENAME}"
!macroend

!macro customUnInstall
  ${ifNot} ${isUpdated}
    ; Remove co-located Launcher data folder on full uninstall (never during upgrades).
    RMDir /r "$INSTDIR Data"
    ; Clean up optional per-user Start-with-Windows login item if registered.
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "dev.skyrimrp.launcher"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Skyrim RP Launcher"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.Skyrim RP Launcher"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.skyrim-rp-launcher"
  ${endIf}
!macroend
