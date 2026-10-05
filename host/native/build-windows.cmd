@echo off
setlocal
set "ROOT=%~dp0../.."
if not defined CC set "CC=gcc"
if not defined HOST_LINK_NATIVE_OUT set "HOST_LINK_NATIVE_OUT=%ROOT%/host/native-bin"
if not exist "%HOST_LINK_NATIVE_OUT%" mkdir "%HOST_LINK_NATIVE_OUT%"
"%CC%" -Os -s -municode "%ROOT%/host/native/hostlink-windows.c" -lwinhttp -lcrypt32 -o "%HOST_LINK_NATIVE_OUT%/windows-x86_64.v3.exe"
exit /b %errorlevel%
