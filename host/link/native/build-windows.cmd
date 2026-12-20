@echo off
setlocal
set "ROOT=%~dp0../../.."
if not defined CC set "CC=gcc"
if not defined HOST_LINK_NATIVE_OUT set "HOST_LINK_NATIVE_OUT=%ROOT%/host/link/native-bin"
if not exist "%HOST_LINK_NATIVE_OUT%" mkdir "%HOST_LINK_NATIVE_OUT%"
"%CC%" -Os -s -municode "%ROOT%/host/link/native/host-link-windows.c" -lwinhttp -o "%HOST_LINK_NATIVE_OUT%/windows-x86_64.v5.exe"
exit /b %errorlevel%
