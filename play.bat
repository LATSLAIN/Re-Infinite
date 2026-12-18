@echo off
rem Re:Zero INFINITY Story Viewer - Windows launcher wrapper.
rem Usage: play.bat "C:\path\to\game.apk"
cd /d "%~dp0"
py -3 play.py %* || python play.py %*
