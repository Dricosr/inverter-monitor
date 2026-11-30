' Executa o start-xmrig.ps1 OCULTO e ESPERA (bWaitOnReturn = True).
'
' Esperar e essencial: mantem a tarefa como "Running" e faz com que parar a
' tarefa realmente encerre o minerador (o start-xmrig.ps1 percebe que o wscript
' pai morreu e mata o xmrig.exe).
'
' intWindowStyle = 0 -> nenhuma janela (o xmrig.exe tambem roda oculto).
Set sh = CreateObject("WScript.Shell")
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""D:\Monero\xmrig\start-xmrig.ps1""", 0, True
