@echo off
rem Prepares this PC for the agents' VMs, once: Hyper-V, a disk with Ubuntu, and the VM helper.
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File vm\set-up.ps1
pause
