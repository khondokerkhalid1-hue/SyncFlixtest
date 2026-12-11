@echo off
setlocal enabledelayedexpansion
title SyncFlix - convert MKV to MP4
echo.
echo  This turns every .mkv file in THIS folder into a browser-friendly .mp4
echo  (and saves text subtitles as .srt). Your original files are not changed.
echo  Only use it on videos you own or have the right to use.
echo.

where ffmpeg >nul 2>nul
if errorlevel 1 (
  echo  FFmpeg was not found. Install it once, then run this file again:
  echo    1. Open the Start menu, type PowerShell and open it.
  echo    2. Run this line:   winget install Gyan.FFmpeg
  echo    3. Close all windows, then double-click this file again.
  echo.
  pause
  exit /b 1
)

set COUNT=0
for %%F in (*.mkv) do (
  set /a COUNT+=1
  echo ------------------------------------------------------------
  echo  %%F
  set "VCODEC="
  for /f "delims=" %%C in ('ffprobe -v error -select_streams v:0 -show_entries stream^=codec_name -of default^=nw^=1:nk^=1 "%%F"') do set "VCODEC=%%C"
  if /i "!VCODEC!"=="h264" (
    echo  video is H.264: copying the video and converting the sound to AAC ^(fast^)
    ffmpeg -hide_banner -loglevel error -stats -y -i "%%F" -map 0:v:0 -map 0:a:0? -c:v copy -c:a aac -b:a 192k -movflags +faststart "%%~nF.mp4"
  ) else (
    echo  video is !VCODEC!: re-encoding to H.264 ^(this can take a long time^)
    ffmpeg -hide_banner -loglevel error -stats -y -i "%%F" -map 0:v:0 -map 0:a:0? -c:v libx264 -preset medium -crf 20 -pix_fmt yuv420p -c:a aac -b:a 192k -movflags +faststart "%%~nF.mp4"
  )
  if errorlevel 1 (
    echo  FAILED: %%F
  ) else (
    echo  done: %%~nF.mp4
  )
  ffmpeg -hide_banner -loglevel error -y -i "%%F" -map 0:s:0 "%%~nF.srt" >nul 2>nul
  for %%S in ("%%~nF.srt") do if exist "%%~S" if %%~zS==0 del "%%~S"
)

if !COUNT!==0 echo  No .mkv files were found. Put this file in the same folder as your .mkv files.
echo.
pause
