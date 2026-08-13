; ─────────────────────────────────────────────────────────────────────
; build/installer.nsh — Custom NSIS hook for Big Vik Claw
; [PROTECTED v8.1.8 — auto-uninstall legacy BigVik installs]
;
; Why: Older installs (v1.0.0-beta1 with 1UP Media Group appId, or any
; pre-v8 installs with different appIds/GUIDs) coexist with the current
; install on the same Windows account. Users end up launching the wrong
; shortcut and reporting bugs that are already fixed in the new build.
;
; What this does: Before main install, scan HKCU\…\Uninstall for any
; entry whose DisplayName starts with "BigVik" or "Big Vik" — if it's
; not our current product, run its silent uninstaller.
;
; Scoped to HKCU only because perMachine=false (per-user install).
; ─────────────────────────────────────────────────────────────────────

!macro customInit
  DetailPrint "Checking for legacy BigVik installs..."

  Push $0
  Push $1
  Push $2
  Push $3
  Push $4

  StrCpy $0 0
  loop_hkcu:
    EnumRegKey $1 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall" $0
    StrCmp $1 "" done_hkcu
    IntOp $0 $0 + 1

    ; Skip our own uninstaller key — don't self-uninstall.
    StrCmp $1 "${UNINSTALL_APP_KEY}" loop_hkcu

    ; Read DisplayName for this entry.
    ReadRegStr $2 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\$1" "DisplayName"
    StrCmp $2 "" loop_hkcu

    ; Match: starts with "BigVik" (6 chars) or "Big Vik" (7 chars).
    StrCpy $3 $2 6
    StrCmp $3 "BigVik" maybe_uninstall
    StrCpy $3 $2 7
    StrCmp $3 "Big Vik" maybe_uninstall
    Goto loop_hkcu

    maybe_uninstall:
      DetailPrint "Found legacy install: $2"
      ; Try QuietUninstallString first (already includes /S or equivalent).
      ReadRegStr $4 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\$1" "QuietUninstallString"
      StrCmp $4 "" try_normal
      DetailPrint "Running quiet uninstaller for: $2"
      ExecWait '$4'
      Goto loop_hkcu

      try_normal:
      ReadRegStr $4 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\$1" "UninstallString"
      StrCmp $4 "" loop_hkcu
      DetailPrint "Running silent uninstaller for: $2"
      ExecWait '$4 /S _?=$INSTDIR'
      Goto loop_hkcu

  done_hkcu:
  DetailPrint "Legacy install check complete."

  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend
