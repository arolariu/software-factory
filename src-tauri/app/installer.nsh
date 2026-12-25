; The installer copies the new files over those of the version before, and leaves the rest. The server's
; have other names in each version, so the old ones would stay for good.
!macro NSIS_HOOK_PREINSTALL
  ; Only a folder of ours has this file. The owner can choose any place to install to.
  ${If} ${FileExists} "$INSTDIR\runtime\runtime.json"
    ; The installer checks this after the hook, but these files may be in use.
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
    RMDir /r "$INSTDIR\runtime"
  ${EndIf}
!macroend
