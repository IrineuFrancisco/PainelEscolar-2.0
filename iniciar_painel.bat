@echo off
echo ==========================================
echo Inicializando o Painel Escolar 2.0...
echo ==========================================
cd /d "%~dp0"
call .\venv\Scripts\activate.bat
python backend\main.py
pause
