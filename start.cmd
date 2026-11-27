@echo off
rem Serves the synth on http://127.0.0.1:8765 and opens it.
rem Chrome won't load the audio engine from a page opened as a plain file.
cd /d "%~dp0"
start "" http://127.0.0.1:8765/index.html
where python >nul 2>nul && (python -m http.server 8765 --bind 127.0.0.1 & goto :eof)
npx -y http-server -p 8765 -a 127.0.0.1 -c-1
