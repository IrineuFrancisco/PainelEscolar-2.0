# Guia de Deploy via GitHub — Painel Escolar 2.0 (SENAI-SP)

Documentação definitiva de implantação e atualização do **Painel Escolar 2.0 (Python / FastAPI)** no container LXC **`103` (`painel-senai`)** hospedado no Proxmox.

## Resumo da Infraestrutura

| Item | Valor |
| --- | --- |
| **Repositório GitHub** | `https://github.com/IrineuFrancisco/PainelEscolar-2.0.git` (via HTTPS) |
| **Acesso Proxmox** | `ssh -p 9922 root@10.187.226.79` → `pct enter 103` |
| **Container LXC** | `103` (`painel-senai`, IP interno `10.0.0.4`) |
| **Diretório no Servidor** | `/var/www/painel-escola` |
| **Porta Interna (FastAPI)** | `80` (com `www-data` + `CAP_NET_BIND_SERVICE`) |
| **URL Externa (TVs / Rede)** | `http://10.187.226.125:8103` *(encaminha para `10.0.0.4:80`)* |
| **Serviço Linux** | `painel-escolar.service` (`systemd`) |

---

## Atualização Rápida do Dia a Dia (Já Implantado)

1. **No Windows (PowerShell)**, dentro da pasta do projeto:
   ```powershell
   git add .
   git commit -m "fix: descricao da alteracao"
   git push
   ```

2. **No container `103`** (`ssh -p 9922 root@10.187.226.79` → `pct enter 103`):
   ```bash
   atualizar-painel
   ```

3. **Na Android TV / Navegador:** recarregue `http://10.187.226.125:8103`.

> [!NOTE]
> O `.env` do servidor **não** está no Git (`.gitignore`) e nunca é sobrescrito pelo `atualizar-painel`.

---

## Instalação Completa do Zero (Referência)

> [!TIP]
> Todos os comandos abaixo usam `printf` em vez de `cat <<'EOF'` para evitar travamentos ao colar do Windows no terminal `pct enter 103`.

### 1. Acessar o Container `103` e Preparar o Ambiente

```powershell
ssh -p 9922 root@10.187.226.79
```

```bash
pct enter 103
```

Instalar dependências do sistema (caso ainda não estejam presentes):

```bash
apt update && apt install -y git python3 python3-venv python3-pip
```

### 2. Clonar o Repositório via HTTPS

*(A rede corporativa bloqueia SSH de saída para `github.com`, portanto o clone é feito via HTTPS.)*

```bash
cd /var/www
git clone https://github.com/IrineuFrancisco/PainelEscolar-2.0.git /var/www/painel-escola
```

*(Se o repositório for tornado privado, use um Fine-grained Personal Access Token somente leitura na URL: `https://SEU_TOKEN@github.com/IrineuFrancisco/PainelEscolar-2.0.git`.)*

### 3. Criar o `.env` de Produção (Porta `80`) e o `venv`

```bash
cd /var/www/painel-escola && printf "PORT=80\nDEV_RELOAD=false\nSUPABASE_URL=https://qfnibnhjdnczxoublxif.supabase.co\nSUPABASE_KEY=SUA_CHAVE_SUPABASE\nSSL_VERIFY=true\nRSS_ALLOWED_DOMAINS=tecnoblog.net,rss.tecmundo.com.br,olhardigital.com.br,canaltech.com.br\n" > .env && chmod 600 .env && python3 -m venv venv && ./venv/bin/pip install --upgrade pip && ./venv/bin/pip install -r requirements.txt
```

> [!WARNING]
> Sempre que editar o `.env` como `root` (especialmente com `sed -i`), devolva a posse ao usuário `www-data`, senão o serviço não conseguirá ler o arquivo:
> ```bash
> chown www-data:www-data /var/www/painel-escola/.env && chmod 600 /var/www/painel-escola/.env
> ```

### 4. Criar e Ativar o Serviço `systemd` (`painel-escolar.service`)

Usa `User=www-data` com `AmbientCapabilities=CAP_NET_BIND_SERVICE` para escutar a porta `80` sem precisar rodar como `root`:

```bash
chown -R www-data:www-data /var/www/painel-escola && chmod 600 /var/www/painel-escola/.env && printf "[Unit]\nDescription=Painel Escolar 2.0 (SENAI-SP)\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nUser=www-data\nGroup=www-data\nAmbientCapabilities=CAP_NET_BIND_SERVICE\nWorkingDirectory=/var/www/painel-escola\nEnvironment=PYTHONUNBUFFERED=1\nExecStart=/var/www/painel-escola/venv/bin/python /var/www/painel-escola/backend/main.py\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=multi-user.target\n" > /etc/systemd/system/painel-escolar.service && systemctl daemon-reload && systemctl enable --now painel-escolar
```

### 5. Criar o Comando `atualizar-painel`

```bash
printf '#!/usr/bin/env bash\nset -euo pipefail\nAPP_DIR="/var/www/painel-escola"\ncd "$APP_DIR"\ngit config --global --add safe.directory "$APP_DIR"\ngit fetch origin main\ngit reset --hard origin/main\n"$APP_DIR/venv/bin/pip" install -q -r "$APP_DIR/requirements.txt"\nchown -R www-data:www-data "$APP_DIR"\nchmod 600 "$APP_DIR/.env"\nsystemctl restart painel-escolar\nsleep 2\nsystemctl --no-pager -l status painel-escolar | head -n 12\n' > /usr/local/bin/atualizar-painel && chmod +x /usr/local/bin/atualizar-painel
```

---

## Validação e Diagnóstico

```bash
# Status do serviço
systemctl --no-pager status painel-escolar

# Logs recentes / em tempo real
journalctl -u painel-escolar -n 25 --no-pager
journalctl -u painel-escolar -f

# Testar endpoints localmente na porta 80
curl -s http://127.0.0.1:80/api/get-avisos | head -c 250; echo
curl -s http://127.0.0.1:80/api/hora-brasilia; echo

# Testar proteção anti-SSRF (deve retornar 403)
curl -s -o /dev/null -w "SSRF status: %{http_code}\n" "http://127.0.0.1:80/api/rss?url=http://127.0.0.1/api/get-avisos"
```

---

## Rollback via Git

Caso alguma atualização apresente problema na Android TV:

```bash
cd /var/www/painel-escola
git log --oneline -n 5
git reset --hard <HASH_DO_COMMIT_ANTERIOR>
chown -R www-data:www-data /var/www/painel-escola
chmod 600 /var/www/painel-escola/.env
systemctl restart painel-escolar
```
