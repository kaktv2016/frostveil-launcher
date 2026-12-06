!macro customHeader
  ; Provide a compile-time InstallDir (no trailing backslash) so NSIS Browse
  ; automatically appends "\Skyrim RP Launcher" when a player picks e.g. D:\.
  InstallDir "$LOCALAPPDATA\Programs\${PRODUCT_FILENAME}"
!macroend

!macro customUnInstall
  ${ifNot} ${isUpdated}
    ; Remove co-located Launcher data folder on full uninstall (never during upgrades).
    RMDir /r "$INSTDIR Data"
  ${endIf}
!macroend
