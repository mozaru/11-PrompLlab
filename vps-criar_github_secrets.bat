@echo off
setlocal
cd /d "%~dp0"
echo =======================================================
echo   CONFIGURACAO DO GITHUB PARA O CI/CD (.github/workflows/deploy.yml)
echo =======================================================

:: ===== PREENCHA AQUI =====
set VPS_HOST=187.41.102.156
set VPS_USER=gitdeploy
:: chave privada SSH (so a privada, sem extensao .pub)
set CHAVE_SSH_ARQUIVO=.vps_chave_ssh.txt
set ENV_PROD_ARQUIVO=.env.prod

set PROJECT_NAME=11promp-lab
set VPS_PROJECT_PATH=/server/projetos/%PROJECT_NAME%
:: ==========================

if not exist "%CHAVE_SSH_ARQUIVO%" (
    echo [ERRO] Arquivo de chave SSH .vps_chave_ssh.txt nao encontrado.
    exit /b 1
)
if not exist "%ENV_PROD_ARQUIVO%" (
    echo [ERRO] Arquivo de producao .env.prod nao encontrado.
    exit /b 1
)

:: Variaveis (vars.*) e secrets (secrets.*) usados por .github/workflows/deploy.yml
echo %VPS_HOST%| gh variable set VPS_HOST
echo %VPS_PROJECT_PATH%| gh variable set VPS_PROJECT_PATH
echo %VPS_USER%| gh variable set VPS_USER
gh secret set VPS_SSH_KEY < "%CHAVE_SSH_ARQUIVO%"

:: Restos de esquemas antigos (Nginx / SERVER_* / login persistente no GHCR), nao usados.
for %%V in (SERVER_HOST SERVER_USER SERVER_PROJECT_PATH GHCR_IMAGE IMAGE_TAG) do gh variable delete %%V >nul 2>&1
for %%S in (SERVER_SSH_KEY GHCR_PULL_TOKEN) do gh secret delete %%S >nul 2>&1

echo.
echo [+] Variaveis e Secrets configurados com sucesso!
echo Lembrete: o .env da VPS e enviado pelo vps-create-proj.bat (copia do .env.prod);
echo a chave publica de .vps_chave_ssh.txt precisa estar em ~/.ssh/authorized_keys do
echo usuario %VPS_USER% na VPS, e ele precisa estar no grupo docker.
endlocal
