' BigVik Silent Launcher — no CMD window
' Double-click this to launch BigVik without a console window
Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)

' Check if electron exists
If Not CreateObject("Scripting.FileSystemObject").FileExists("node_modules\electron\dist\electron.exe") Then
    WshShell.Run "cmd /c npm install && pause", 1, True
End If

' Launch electron silently (0 = hidden window)
WshShell.Run """.\node_modules\electron\dist\electron.exe"" .", 0, False
