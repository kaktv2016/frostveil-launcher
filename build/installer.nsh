!macro customUnInstall
  ${ifNot} ${isUpdated}
    ; Remove co-located Launcher data folder on full uninstall (never during upgrades).
    RMDir /r "$INSTDIR Data"
  ${endIf}
!macroend
