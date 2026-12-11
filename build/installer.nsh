; ============================================================================
; Runtime Live Machine Pro — personalizzazioni dell'installatore Windows (NSIS)
;
; electron-builder include questo file da solo (build/installer.nsh) e, se trova
; la macro `customCheckAppRunning`, la usa al posto del proprio controllo
; «il programma è aperto?».
;
; v1.15.41 — perché esiste.
; L'11/12/2026, aggiornando dalla 1.15.39 alla 1.15.40, l'installazione si è
; fermata su «Runtime Live Machine Pro non può essere chiuso. Chiudilo
; manualmente e clicca su Riprova». Il programma vecchio era rimasto in memoria
; senza finestra, bloccato in uscita, e l'installatore non lo ha chiuso.
;
; Il controllo di serie di electron-builder 24.13.3 lancia `tasklist` e `taskkill`
; scrivendo il percorso come `%SYSTEMROOT%\System32\cmd.exe`: nsExec passa la riga
; a CreateProcess così com'è, la variabile d'ambiente non viene risolta, il
; comando non parte e l'esito («error») viene letto come «programma non aperto».
; Quel controllo quindi non trova e non chiude mai nulla (verificato con un
; installatore di prova: vedi docs/changelogs/current/1.15.41.md). Finché il
; programma esce da solo non se ne accorge nessuno; quando non esce,
; l'installazione prosegue e si ferma più avanti sui file occupati.
;
; Qui il controllo è rifatto con i percorsi veri ($SYSDIR) e in tre passi:
;   1. richiesta di chiusura (il programma può ancora uscire da solo);
;   2. chiusura forzata per nome dell'eseguibile;
;   3. chiusura forzata di tutto ciò che gira dalla cartella di installazione
;      (anche FFmpeg lanciato dal programma), con PowerShell.
; Dopo ogni passo si guarda se il programma c'è ancora. Il messaggio «non può
; essere chiuso» resta solo come ultima risorsa.
;
; Nota: niente `taskkill /t`. Durante un aggiornamento l'installatore è figlio
; del programma: chiudere l'albero dei processi chiuderebbe anche lui.
; ============================================================================

!include "LogicLib.nsh"

; 0 = almeno un processo con quel nome gira per l'utente corrente.
; 1 = nessuno. Qualunque altro valore («error», «timeout») = non si è potuto
; guardare: lo si tratta come «non in esecuzione», per non bloccare l'installazione.
; Le virgolette doppie esterne con /s servono a cmd per lasciare intatte quelle interne.
!macro rlmpFindProcess _IMAGE _RESULT
  nsExec::Exec `"$SYSDIR\cmd.exe" /s /c ""$SYSDIR\tasklist.exe" /FI "USERNAME eq %USERNAME%" /FI "IMAGENAME eq ${_IMAGE}" /FO csv | "$SYSDIR\find.exe" "${_IMAGE}""`
  Pop ${_RESULT}
!macroend

; _FORCE: "" = chiede alle finestre di chiudersi; "/f" = termina i processi.
; Senza filtri: i processi di altri utenti non si possono comunque terminare
; senza diritti di amministratore, e ogni filtro in più è un punto in cui il
; comando può fallire.
!macro rlmpKillProcess _IMAGE _FORCE
  nsExec::Exec `"$SYSDIR\taskkill.exe" ${_FORCE} /im "${_IMAGE}"`
  Pop $2 ; esito non usato: conta solo il controllo successivo
!macroend

; Termina tutto ciò che è stato avviato da un eseguibile dentro _DIR, escluso
; l'installatore stesso (che potrebbe essere stato lanciato da lì).
!macro rlmpKillByFolder _DIR
  System::Call 'kernel32::GetCurrentProcessId() i .r1'
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith('${_DIR}\', [System.StringComparison]::OrdinalIgnoreCase) -and $$_.ProcessId -ne $1 } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"`
  Pop $2
!macroend

; Chiude il programma e non torna finché non è chiuso (o l'utente annulla).
; Registri usati: $R0 (esito della ricerca), $R1 (contatore), $1 e $2 (appoggio):
; gli stessi che il controllo di serie già sovrascrive in questo punto.
!macro rlmpCloseRunningApp _IMAGE _DIR
  !insertmacro rlmpKillProcess "${_IMAGE}" ""
  Sleep 500
  StrCpy $R1 0
  ${Do}
    !insertmacro rlmpFindProcess "${_IMAGE}" $R0
    ${If} $R0 != 0
      ${ExitDo}
    ${EndIf}

    Sleep 700
    !insertmacro rlmpKillProcess "${_IMAGE}" "/f"
    Sleep 300
    !insertmacro rlmpFindProcess "${_IMAGE}" $R0
    ${If} $R0 != 0
      ${ExitDo}
    ${EndIf}

    !insertmacro rlmpKillByFolder "${_DIR}"
    Sleep 500
    !insertmacro rlmpFindProcess "${_IMAGE}" $R0
    ${If} $R0 != 0
      ${ExitDo}
    ${EndIf}

    IntOp $R1 $R1 + 1
    ${If} $R1 >= 2
      ; Due giri completi senza riuscirci: è probabile che giri con diritti più
      ; alti di quelli dell'installatore. Si chiede all'utente.
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY +2
      Quit
      StrCpy $R1 0
    ${Else}
      Sleep 1500
    ${EndIf}
  ${Loop}
!macroend

!macro customCheckAppRunning
  ; Come nel controllo di serie: se l'installatore ha lo stesso nome del
  ; programma non si tocca nulla (si chiuderebbe da solo).
  ${If} $EXEFILE != "${APP_EXECUTABLE_FILENAME}"
    ${If} ${isUpdated}
      ; aggiornamento: il programma ha appena lanciato l'installatore e sta uscendo
      Sleep 500
    ${EndIf}

    !insertmacro rlmpFindProcess "${APP_EXECUTABLE_FILENAME}" $R0
    ${If} $R0 == 0
      ${If} ${isUpdated}
        Sleep 1000
      ${Else}
        MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK +2
        Quit
      ${EndIf}

      DetailPrint `Closing running "${PRODUCT_NAME}"...`
      !insertmacro rlmpCloseRunningApp "${APP_EXECUTABLE_FILENAME}" "$INSTDIR"
    ${EndIf}
  ${EndIf}
!macroend
