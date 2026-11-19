@echo off
setlocal EnableExtensions
cd /d "%~dp0"
rem Caminhos relativos: o script ja esta na pasta do projeto (evita problemas com
rem caracteres especiais no caminho, como parenteses, dentro de blocos if).
set "SCRIPT_DIR="

icacls .vps_chave_ssh.txt /inheritance:r
icacls .vps_chave_ssh.txt /grant:r "%USERNAME%:F"

set "PROJECT_NAME=11promp-lab"
set "SSH_PORT=22"
set "SSH_KEY=%SCRIPT_DIR%.vps_chave_ssh.txt"
set "SSH_TARGET=gitdeploy@187.41.102.156"
if "%RESET_DATABASES%"=="" set "RESET_DATABASES=0"
if not "%~1"=="" set "SSH_TARGET=%~1"

if not exist "%SSH_KEY%" (
    echo ERRO: chave SSH nao encontrada: .vps_chave_ssh.txt
    exit /b 1
)

set "LOCAL_ENV=%SCRIPT_DIR%.env.prod"
set "LOCAL_COMPOSE=%SCRIPT_DIR%docker-compose.yaml"
set "REMOTE_PROJECT_DIR=/server/projetos/%PROJECT_NAME%"

if not exist "%LOCAL_ENV%" (
    echo ERRO: arquivo local nao encontrado: .env.prod
    exit /b 1
)
if not exist "%LOCAL_COMPOSE%" (
    echo ERRO: arquivo local nao encontrado: docker-compose.yaml
    exit /b 1
)

echo Criando diretorios remotos...
ssh -i "%SSH_KEY%" -p "%SSH_PORT%" "%SSH_TARGET%" "mkdir -p '%REMOTE_PROJECT_DIR%' '%REMOTE_PROJECT_DIR%/data-protection-keys'"
if errorlevel 1 exit /b 1

echo Enviando .env.prod para %REMOTE_PROJECT_DIR%/.env...
scp -i "%SSH_KEY%" -P "%SSH_PORT%" "%LOCAL_ENV%" "%SSH_TARGET%:%REMOTE_PROJECT_DIR%/.env"
if errorlevel 1 exit /b 1
ssh -i "%SSH_KEY%" -p "%SSH_PORT%" "%SSH_TARGET%" "chmod 600 '%REMOTE_PROJECT_DIR%/.env'"
if errorlevel 1 exit /b 1

echo Enviando docker-compose.yaml para %REMOTE_PROJECT_DIR%/docker-compose.yaml...
scp -i "%SSH_KEY%" -P "%SSH_PORT%" "%LOCAL_COMPOSE%" "%SSH_TARGET%:%REMOTE_PROJECT_DIR%/docker-compose.yaml"
if errorlevel 1 exit /b 1

if "%RESET_DATABASES%"=="1" (
    echo Removendo containers e volumes da stack do projeto...
    ssh -i "%SSH_KEY%" -p "%SSH_PORT%" "%SSH_TARGET%" "cd '%REMOTE_PROJECT_DIR%' && docker compose down -v --remove-orphans"
    if errorlevel 1 exit /b 1
)

rem GHCR privado: o servidor nao tem credencial do registry. Usa a imagem local
rem com tag `deploy` (marcada pelo CI); se ainda nao existir, o deploy e feito pelo GitHub.
echo Subindo stack do projeto com a imagem local do ultimo deploy...
ssh -i "%SSH_KEY%" -p "%SSH_PORT%" "%SSH_TARGET%" "cd '%REMOTE_PROJECT_DIR%' && img=$(docker compose config --images | grep ghcr.io | head -1) && if docker image inspect $img >/dev/null 2>&1; then echo Usando imagem local: $img; docker compose up -d && docker compose ps; else echo Imagem $img ainda nao esta no servidor. Rode: gh workflow run deploy.yml; fi"
if errorlevel 1 exit /b 1

echo.
echo Arquivos enviados com sucesso.
echo Projeto: %PROJECT_NAME%
echo Compose: %REMOTE_PROJECT_DIR%/docker-compose.yaml
echo Env:     %REMOTE_PROJECT_DIR%/.env
endlocal
