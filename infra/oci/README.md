# Guia de Hospedagem Produção — Oracle Cloud Always Free (São Paulo) + Domínio `.com.br`

Este guia coloca **toda a infraestrutura de voz, transmissão de tela 1080p60/1440p60 e Bot de Música** do Cafofo online em **São Paulo (`10–30 ms` de ping no Brasil)** com custo **R\$ 0/mês de servidor** e **10 TB/mês de banda de saída (egress) grátis**.

---

## Arquitetura na VM Oracle Cloud

Tudo sobe junto em um único `docker-compose.prod.yml` (`arm64` ou `amd64`):

- **`livekit`** (`livekit/livekit-server:latest`, `host` network): SFU WebRTC (voz + vídeo H.264 GPU + `dynacast` + TURN UDP).
- **`cafofo-server`** (`apps/server/Dockerfile`): sinalização WebSocket + emissão de tokens LiveKit + Bot de Música (`yt-dlp` + `deno` + `ffmpeg` + plugin `bgutil`). Escuta apenas em `127.0.0.1:3001`.
- **`bgutil-pot`** (`brainicism/bgutil-ytdlp-pot-provider:latest`): sidecar automático em `127.0.0.1:4416` que gera PO-Tokens para o `yt-dlp` evitar bloqueio anti-bot do YouTube em IPs de datacenter.
- **`caddy`** (`caddy:2-alpine`): emite e renova automaticamente os certificados HTTPS/WSS (Let's Encrypt) para `api.seudominio.com.br` e `rtc.seudominio.com.br`.

---

## Passo 1 — Criar a Conta e a VM na Oracle Cloud (São Paulo)

1. Crie sua conta em [cloud.oracle.com](https://cloud.oracle.com/) escolhendo **Home Region: `Brazil East (Sao Paulo)` (`sa-saopaulo-1`)**.
   - A Oracle pede um cartão de crédito real (não pré-pago) apenas para verificar identidade — a cobrança no Always Free é **R\$ 0,00**.
2. **Dica de ouro contra o erro `"Out of capacity"` na ARM em São Paulo:**
   - As VMs ARM Always Free (`VM.Standard.A1.Flex`, até **4 OCPUs + 24 GB RAM**) costumam dar *"Out of capacity"* em contas Free recém-criadas.
   - Se acontecer, clique em **Upgrade to Paid Account (Pay-As-You-Go)** dentro do painel da Oracle e crie um **Budget Alert de R\$ 0,01** em *Billing & Cost Management → Budgets*.
   - Em Pay-As-You-Go você **continua recebendo 100% da cota Always Free grátis** (até 4 OCPUs ARM, 24 GB RAM, 200 GB de disco e 10 TB egress/mês = **fatura R\$ 0,00**), mas fura a fila de capacidade na hora!
3. Crie a instância em **Compute → Instances → Create Instance**, seguindo **todas as abas do assistente**:

   #### Aba 1 — Basic information (Informações básicas)
   - **Name:** `cafofo-sp`
   - **Create in compartment:** deixe o padrão (`root` ou o compartimento principal da conta).
   - **Placement → Availability domain:** deixe `AD-1` (São Paulo tem 1 AD).
   - **Placement → Capacity type / Fault domain:** deixe o padrão (*On-demand capacity* / *Let Oracle choose*).
   - **Image and shape → Image:** clique em **Change image** → selecione **Canonical Ubuntu** → **Canonical Ubuntu 24.04** *(confira que aparece compatível com ARM / `aarch64` e marcada como `Always Free-eligible`)* → clique em **Select image**. *(Não use Oracle Linux — os scripts abaixo são para Ubuntu.)*
   - **Image and shape → Shape:** clique em **Change shape** → **Virtual machine** → **Ampere** → marque **`VM.Standard.A1.Flex`** (`Always Free-eligible`) → ajuste:
     - **Number of OCPUs:** `4` *(ou `2` se quiser guardar metade da cota gratuita)*
     - **Memory (GB):** `24` *(ou `12`)*
     - Clique em **Select shape**.
   - **Security attributes / Tags / Advanced:** deixe tudo no padrão e clique em **Next**.

   #### Aba 2 — Security (Segurança)
   - **Shielded instance:** deixe **desmarcado** (padrão).
   - **Confidential computing:** deixe **desmarcado** (padrão).
   - **OS Management / Oracle Cloud Agent:** deixe os padrões marcados (não precisa alterar nada).
   - *(Se o bloco **Add SSH keys** aparecer aqui na sua tela, já gere e baixe a chave privada conforme descrito na Aba 3 abaixo.)*
   - Clique em **Next**.

   #### Aba 3 — Networking (Rede)
   - **VNIC name:** deixe o padrão (ou `cafofo-vnic`).
   - **Primary network:**
     - Se for a primeira VM da conta: selecione **Create new virtual cloud network** (deixe o nome padrão) e **Create new public subnet** marcada.
     - Se já existir uma VCN criada: selecione **Select existing virtual cloud network** e garanta que a subnet escolhida é uma **Public Subnet** *(nunca Private Subnet)*.
   - **Public IPv4 address:** marque obrigatoriamente **Assign a public IPv4 address** ✅.
   - **Private IPv4 address:** deixe **Automatically assign private IPv4 address**.
   - **IPv6 address:** deixe desmarcado.
   - **Network security groups / DNS record:** deixe padrão (as portas serão abertas na Security List da VCN no Passo 2).
   - **Add SSH keys** *(obrigatório para conectar na VM)*:
     - Marque **Generate a key pair for me**.
     - Clique em **Download private key** e salve em `C:\Users\<seu-usuario>\.ssh\oci_cafofo.key`.
     - Clique em **Download public key** (backup).
     - ⚠️ **Baixe a chave privada antes de avançar** — a Oracle não permite baixar novamente depois!
   - Clique em **Next**.

   #### Aba 4 — Storage (Armazenamento)
   - **Boot volume:**
     - Marque **Specify a custom boot volume size**.
     - **Boot volume size (GB):** coloque **`100`** *(o Always Free inclui até 200 GB totais gratuitos; os 47 GB padrão enchem rápido com Docker + compilação Rust)*.
     - **VPU (Volume Performance Units):** deixe em **`10` (Balanced)** ⚠️ — **não aumente para Higher Performance**, pois acima de 10 VPUs pode gerar cobrança fora do Always Free!
     - **Encryption:** deixe o padrão (**Encrypt using Oracle-managed keys**; *In-transit encryption* pode ficar desmarcado/padrão).
   - **Block volumes:** não adicione nenhum volume extra (deixe vazio).
   - Clique em **Next**.

   #### Aba 5 — Review (Revisão)
   - Confira os 5 itens críticos antes de criar:
     1. **Image:** `Canonical Ubuntu 24.04` (ARM / `aarch64`)
     2. **Shape:** `VM.Standard.A1.Flex` (`4 OCPUs`, `24 GB RAM` — `Always Free-eligible`)
     3. **Subnet / Public IPv4:** Public subnet + **Assign a public IPv4 address: Yes**
     4. **Boot volume:** `100 GB` com `10 VPUs (Balanced)`
     5. **SSH private key:** arquivo `.key` já salvo no seu PC
   - Clique em **Create** e aguarde ~1 minuto o status mudar de *Provisioning* para **Running**.

4. **Fixar IP Público (Reserved IP):**
   - Na página da instância criada → aba **Networking** (ou *Attached VNICs*) → clique na VNIC principal → **IPv4 Addresses** → clique nos `...` do IP → **Edit** → troque *Ephemeral public IP* para **No public IP** (salve), depois **Edit** novamente → **Reserved public IP** → **Create new reserved public IP** (ex.: `cafofo-ip`). Assim o IP nunca muda se você reiniciar a VM.

---

## Passo 2 — Abrir as Portas de Firewall (OCI + Ubuntu)

### 2.1 No Painel da Oracle Cloud (VCN Security List)
Em **Networking → Virtual Cloud Networks → sua VCN → Public Subnet → Default Security List → Add Ingress Rules**, adicione (Source CIDR `0.0.0.0/0`):

| Protocolo | Porta(s) | Finalidade |
| :--- | :--- | :--- |
| TCP | `22` | SSH (já vem aberta) |
| TCP | `80` | Challenge HTTP do Let's Encrypt (Caddy) |
| TCP | `443` | HTTPS / WSS (`api.*` e `rtc.*`) |
| TCP | `7881` | WebRTC fallback sobre TCP (LiveKit) |
| UDP | `3478` | STUN / TURN UDP embutido do LiveKit |
| UDP | `50000-60000` | Fluxo de mídia WebRTC (voz + vídeo 1080p60/1440p60) |

> **Não abra** as portas `3001`, `4416` nem `7880` para a internet — elas ficam protegidas atrás do Caddy.

### 2.2 Dentro da VM Ubuntu (MUITO IMPORTANTE na Oracle Cloud!)
As imagens Ubuntu da Oracle vêm com regras `iptables REJECT` que bloqueiam 80/443/UDP mesmo depois de abrir no painel da VCN. Conecte via SSH e rode **uma única vez**:

```bash
ssh -i ~/.ssh/oci_cafofo.key ubuntu@<IP_DA_VM>

# Instala Docker + Compose plugin
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER

# Libera as portas no iptables da VM e persiste após reboot
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 7881 -j ACCEPT
sudo iptables -I INPUT 6 -p udp --dport 3478 -j ACCEPT
sudo iptables -I INPUT 6 -p udp --dport 50000:60000 -j ACCEPT
sudo netfilter-persistent save
```

*(Saia e entre novamente no SSH para o grupo `docker` entrar em vigor.)*

---

## Passo 3 — Domínio `.com.br` + Cloudflare DNS Grátis

1. Registre seu domínio em [registro.br](https://registro.br/) (~R\$ 40/ano).
2. Crie uma conta grátis em [dash.cloudflare.com](https://dash.cloudflare.com/), adicione o domínio e troque os 2 servidores DNS no Registro.br pelos nameservers da Cloudflare.
3. Crie os registros DNS na Cloudflare:

| Tipo | Nome | Destino | Proxy Cloudflare |
| :--- | :--- | :--- | :--- |
| `A` | `api` | `<IP_PUBLICO_OCI>` | **DNS Only (nuvem cinza)** *(recomendado p/ WebSocket longo)* |
| `A` | `rtc` | `<IP_PUBLICO_OCI>` | **DNS Only (nuvem cinza — OBRIGATÓRIO para WebRTC UDP!)** |
| `CNAME` | `@` | `cafofo-landing.pages.dev` | Proxied (nuvem laranja) |
| `CNAME` | `app` | `cafofo.pages.dev` | Proxied (nuvem laranja) |
| `CNAME` | `releases` | Bucket R2 Custom Domain | Proxied (nuvem laranja) |

*(No painel do Cloudflare Pages, adicione `seudominio.com.br` no projeto `cafofo-landing` e `app.seudominio.com.br` no projeto `cafofo`; no R2, adicione `releases.seudominio.com.br` como Custom Domain do bucket de releases.)*

---

## Passo 4 — Configurar `.env` na VM e Fazer Deploy com 1 Comando

1. Na VM, crie o arquivo de segredos (que **nunca** vai para o Git):
   ```bash
   sudo mkdir -p /opt/cafofo/infra/oci/secrets
   sudo chown -R ubuntu:ubuntu /opt/cafofo
   ```
2. Gere suas chaves aleatórias do LiveKit na própria VM:
   ```bash
   echo "LIVEKIT_API_KEY=API$(openssl rand -hex 12)"
   echo "LIVEKIT_API_SECRET=$(openssl rand -hex 32)"
   ```
3. Crie `/opt/cafofo/infra/oci/.env` usando [`.env.example`](.env.example) como base (preenchendo `CAFOFO_API_DOMAIN`, `CAFOFO_RTC_DOMAIN`, `ACME_EMAIL`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`).
4. Do seu PC Windows (na raiz do repositório Cafofo), rode o deploy automatizado:
   ```powershell
   pnpm deploy:oci -- -ServerHost ubuntu@<IP_DA_VM> -SshKeyPath "$env:USERPROFILE\.ssh\oci_cafofo.key" -SyncWebApp
   ```
   - O script envia o código, gera `livekit.yaml` na VM, compila o `cafofo-server` em ARM64 nativo, sobe `livekit` + `bgutil-pot` + `cafofo-server` + `caddy`, testa `https://api.seudominio.com.br/health`, atualiza `apps/desktop/.env.production` e já publica o Web App no Cloudflare Pages!

5. **Publicar a atualização automática do Desktop para todos os amigos:**
   - Atualize `"version"` em `apps/desktop/src-tauri/tauri.conf.json` e `apps/desktop/package.json` (ex.: `0.1.9`) e rode:
     ```powershell
     pnpm release
     ```
   - Quem já tiver o Cafofo instalado vai receber o banner de atualização automática apontando para a nova infra em São Paulo!

---

## Passo 5 — Manutenção Leve & Dicas Úteis

- **Ver logs em tempo real na VM:**
  ```bash
  docker compose -f /opt/cafofo/infra/oci/docker-compose.prod.yml logs -f --tail=100
  ```
- **Manter `yt-dlp` sempre atualizado (YouTube muda toda semana):**
  Agende um cron mensal/semanal na VM para reconstruir o `cafofo-server` com a versão mais nova do `yt-dlp` e puxar a imagem mais nova do `bgutil-pot`:
  ```bash
  # Exemplo: toda segunda-feira às 05:00 da manhã
  0 5 * * 1 cd /opt/cafofo/infra/oci && docker compose --env-file .env -f docker-compose.prod.yml pull bgutil-pot && docker compose --env-file .env -f docker-compose.prod.yml up -d --build cafofo-server bgutil-pot
  ```
- **Se o YouTube um dia exigir cookies mesmo com `bgutil-pot`:**
  Exporte `cookies.txt` de uma conta secundária, copie para `/opt/cafofo/infra/oci/secrets/cookies.txt`, defina `YTDLP_COOKIES_FILE=/etc/cafofo/cookies.txt` no `.env` da VM e reinicie o `cafofo-server`.
- **Evitar pausa automática de 7 dias do Supabase Free:**
  Enquanto o seu grupo entrar ao menos 1x por semana, o Supabase não pausa. Se ficarem viajando, você pode agendar um `curl` leve a cada 3 dias no cron da própria VM Oracle consultando o endpoint REST público do Supabase.
