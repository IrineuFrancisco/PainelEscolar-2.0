# Guia de Deploy via GitHub — Painel Escolar 2.0

Este guia descreve a implantação e atualização do **Painel Escolar 2.0 (Python / FastAPI)** via **GitHub + Terminal** no container LXC **`103` (`painel-senai`)** hospedado no Proxmox (`10.187.226.79`).

> [!IMPORTANT]
> O arquivo `.env` (com chaves do Supabase/APIs) e a pasta `venv/` estão protegidos no `.gitignore` e **nunca** sobem para o GitHub. O `.env` é criado uma única vez no servidor e permanece intacto a cada `git pull`.

---

## 1. Subir o Projeto para o GitHub (Windows — feito 1 vez)

1. Crie um repositório **privado** no GitHub (ex.: `painel-escolar-2.0`), **sem** adicionar README ou `.gitignore` (já existem no projeto).
2. No **PowerShell do Windows**, dentro da pasta do projeto, inicialize o Git e envie o código:

```powershell
cd "C:\Users\Instrutor\OneDrive - SESISENAISP - Corporativo\Área de Trabalho\painel-escolar 2.0"

git init
git branch -M main
git add .
git status
```

> [!CAUTION]
> Antes do commit, confira na saída do `git status` que **`.env`** e **`venv/`** **NÃO** aparecem na lista.

```powershell
git commit -m "feat: painel escolar 2.0 (fastapi + tema escuro senai)"
git remote add origin https://github.com/SEU_USUARIO/painel-escolar-2.0.git
git push -u origin main
```

---

## 2. Acessar o Container `103` e Parar a Versão Antiga (Node.js)

No **PowerShell do Windows**, conecte ao Proxmox e entre no container `103`:

```powershell
ssh -p 9922 root@10.187.226.79
```

No Proxmox (`root@ss283ehyper1`):

```bash
pct enter 103
```

*(Ou, se o SSH direto estiver configurado: `ssh -p 2204 root@10.187.226.120` / `ssh painel-senai`.)*

Dentro de `root@painel-senai`, identifique e pare o serviço antigo que ocupa a porta `3001`:

```bash
ss -tulpn | grep 3001
systemctl list-units --type=service | grep -i painel
pm2 list 2>/dev/null
```

Pare o serviço encontrado e faça backup da pasta antiga:

```bash
# Se estiver no PM2:
pm2 stop all && pm2 delete all && pm2 save

# Se estiver no systemd (troque pelo nome real do serviço):
# systemctl disable --now painel-escola

mv /var/www/painel-escola /var/www/painel-escola-backup-$(date +%Y%m%d)
```

Instale os pacotes necessários no container:

```bash
apt update
apt install -y git python3 python3-venv python3-pip
```

---

## 3. Autorizar o Container no GitHub (Somente Leitura)

### Opção A — Deploy Key SSH (Recomendado para repositório privado)

1. No container `103`, gere uma chave SSH exclusiva para o deploy:
   ```bash
   ssh-keygen -t ed25519 -C "lxc103-painel-senai" -f /root/.ssh/github_painel -N ""
   cat /root/.ssh/github_painel.pub
   ```
2. Copie a linha exibida e, no GitHub, vá em:
   **Repositório → Settings → Deploy keys → Add deploy key**
   - Title: `LXC 103 - painel-senai`
   - Key: cole a chave pública
   - **Deixe desmarcada** a opção *Allow write access* (somente leitura).
3. Configure o `/root/.ssh/config` no container (já usando a porta `443` para evitar bloqueio de firewall na porta 22):
   ```bash
   cat <<'EOF' >> /root/.ssh/config
   Host github.com
       HostName ssh.github.com
       Port 443
       User git
       IdentityFile /root/.ssh/github_painel
       IdentitiesOnly yes
   EOF
   chmod 600 /root/.ssh/config
   ssh -T git@github.com
   ```
   *(Deve responder `Hi SEU_USUARIO/painel-escolar-2.0! You've successfully authenticated...`.)*

### Opção B — HTTPS com Personal Access Token (Alternativa)

Se preferir HTTPS, gere um **Fine-grained Personal Access Token** (permissão `Contents: Read-only` apenas no repositório) e use no clone:
`git clone https://SEU_TOKEN@github.com/SEU_USUARIO/painel-escolar-2.0.git /var/www/painel-escola`

---

## 4. Clonar, Configurar `.env` e Instalar o `venv`

No container `103`:

```bash
git clone git@github.com:SEU_USUARIO/painel-escolar-2.0.git /var/www/painel-escola
cd /var/www/painel-escola

# Criar .env a partir do exemplo
cp .env.example .env
nano .env
```

Preencha no `.env` do servidor:

```env
PORT=3001
DEV_RELOAD=false
SUPABASE_URL=https://qfnibnhjdnczxoublxif.supabase.co
SUPABASE_KEY=SUA_CHAVE_SUPABASE
SSL_VERIFY=true
RSS_ALLOWED_DOMAINS=tecnoblog.net,rss.tecmundo.com.br,olhardigital.com.br,canaltech.com.br
```

> [!NOTE]
> Se o servidor Linux estiver atrás de um proxy corporativo com inspeção SSL que cause erro de certificado, altere `SSL_VERIFY=false` (ou informe `SSL_CA_BUNDLE=/caminho/do/certificado.pem`).

Restrinja a permissão do `.env` e crie o ambiente virtual Python:

```bash
chmod 600 /var/www/painel-escola/.env

python3 -m venv venv
./venv/bin/pip install --upgrade pip
./venv/bin/pip install -r requirements.txt
```

Faça um teste rápido manual (`Ctrl+C` para sair após ver `Application startup complete.`):

```bash
./venv/bin/python backend/main.py
```

---

## 5. Criar Serviço `systemd` (`painel-escolar.service`)

Ajuste o dono dos arquivos para `www-data` e registre o serviço com reinício automático:

```bash
chown -R www-data:www-data /var/www/painel-escola
chmod 600 /var/www/painel-escola/.env

cat <<'EOF' > /etc/systemd/system/painel-escolar.service
[Unit]
Description=Painel Escolar 2.0 (SENAI-SP)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=www-data
Group=www-data
WorkingDirectory=/var/www/painel-escola
Environment=PYTHONUNBUFFERED=1
ExecStart=/var/www/painel-escola/venv/bin/python /var/www/painel-escola/backend/main.py
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now painel-escolar
systemctl status painel-escolar
```

---

## 6. Criar Script de Atualização em 1 Comando (`atualizar-painel`)

No container `103`, crie o comando `/usr/local/bin/atualizar-painel`:

```bash
cat <<'EOF' > /usr/local/bin/atualizar-painel
#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/var/www/painel-escola"
cd "$APP_DIR"

echo ">>> Baixando atualizações do GitHub..."
git config --global --add safe.directory "$APP_DIR"
git fetch origin main
git reset --hard origin/main

echo ">>> Verificando dependências Python..."
"$APP_DIR/venv/bin/pip" install -q -r "$APP_DIR/requirements.txt"

echo ">>> Ajustando permissões..."
chown -R www-data:www-data "$APP_DIR"
chmod 600 "$APP_DIR/.env"

echo ">>> Reiniciando serviço painel-escolar..."
systemctl restart painel-escolar
sleep 2
systemctl --no-pager -l status painel-escolar | head -n 15

echo ">>> Concluído!"
EOF

chmod +x /usr/local/bin/atualizar-painel
```

### Fluxo do dia a dia para atualizar o painel

1. **No Windows (PowerShell):**
   ```powershell
   git add .
   git commit -m "fix: ajuste no layout do painel"
   git push
   ```
2. **No container `103` (`root@painel-senai`):**
   ```bash
   atualizar-painel
   ```

---

## 7. Validação e Rollback

### Validar no terminal do container `103`

```bash
curl -I http://localhost:3001/
curl -s http://localhost:3001/api/get-avisos | head -c 300; echo
curl -s http://localhost:3001/api/hora-brasilia; echo
curl -s -o /dev/null -w "SSRF status: %{http_code}\n" "http://localhost:3001/api/rss?url=http://127.0.0.1:3001/api/get-avisos"
journalctl -u painel-escolar -f
```

### Rollback instantâneo via Git (se alguma atualização quebrar)

```bash
cd /var/www/painel-escola
git log --oneline -n 5
git reset --hard <HASH_DO_COMMIT_ANTERIOR>
chown -R www-data:www-data /var/www/painel-escola
systemctl restart painel-escolar
```

### Voltar para o backup antigo em Node.js (emergência)

```bash
systemctl disable --now painel-escolar
mv /var/www/painel-escola /var/www/painel-escola-python
mv /var/www/painel-escola-backup-YYYYMMDD /var/www/painel-escola
# Suba novamente o serviço Node.js anterior (pm2 ou systemd)
```
