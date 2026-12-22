<p align="center">
  <img src="apps/desktop/public/logo-full.png" alt="Cafofo" width="160" />
</p>

<h1 align="center">Cafofo</h1>

<p align="center">
  Voz, chat, transmissão de tela e música com a galera — sem comer metade da sua RAM no meio da partida.
</p>

<p align="center">
  <a href="https://github.com/PROTHOTYPE/cafofo/actions/workflows/ci.yml">
    <img src="https://github.com/PROTHOTYPE/cafofo/actions/workflows/ci.yml/badge.svg" alt="CI" />
  </a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20Web-18181B?style=flat" alt="Windows e Web" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-B91C1C?style=flat" alt="Licença MIT" />
  </a>
</p>

<p align="center">
  <a href="https://cafofo-landing.pages.dev"><strong>Baixar para Windows</strong></a>
  &nbsp;·&nbsp;
  <a href="https://cafofo.pages.dev"><strong>Abrir no Navegador</strong></a>
</p>

---

## A ideia

O Cafofo nasceu da vontade de ter um lugar nosso pra colar em call de madrugada, transmitir o jogo, ouvir música junto e personalizar o perfil do jeito que a gente quiser — sem paywall pra trocar um banner e sem depender de cliente pesado roubando FPS atrás do jogo.

Hoje ele roda como **app desktop no Windows** (Tauri v2 + Rust, com bandeja do sistema, autostart e atualização automática) e também direto no **navegador**.

## Benchmark real: Cafofo vs Discord

Em vez de chutar número, medimos os dois clientes rodando lado a lado no mesmo PC (**Intel Core i5-12400 · 16 GB RAM · Windows x64**), somando o **Private Working Set** de todos os processos (`Cafofo v0.1.9` em Rust + Tauri/WebView2 vs `Discord v1.0.9275` em Electron 44) — com **RNNoise, bot de música e efeitos de GPU ligados** no Cafofo (Modo PC Fraco desativado):

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/benchmark-call.jpg" alt="Benchmark Cafofo vs Discord em call com música" width="100%" />
      <br />
      <sub><strong>Em call + música</strong> (ambas as janelas abertas)</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/benchmark-idle.jpg" alt="Benchmark Cafofo vs Discord fora de call" width="100%" />
      <br />
      <sub><strong>Fora de call</strong> (Cafofo aberto na tela vs Discord minimizado)</sub>
    </td>
  </tr>
</table>

| Métrica (Windows x64 · 8 vs 8 processos) | Cafofo `v0.1.9` | Discord `v1.0.9275` | Diferença |
| :--- | :---: | :---: | :---: |
| **RAM real em call + música** *(Private Working Set)* | **255 MB** | 503 MB | **-49,3%** *(1,97× menor)* |
| **RAM real fora de call** *(Private Working Set)* | **192 MB** | 433 MB | **-55,6%** *(2,25× menor)* |
| **Interface / Renderer em call** | **113 MB** | 392 MB | **-71,3%** *(3,48× menor)* |
| **RAM total mapeada em call** *(Working Set)* | **666 MB** | 1.034 MB | **-35,6%** *(-368 MB)* |
| **Espaço total no SSD** *(instalação + dados/cache)* | **40,6 MB** *(19,2 MB app)* | 1,68 GB *(481 MB app)* | **-97,6%** *(42× menor)* |
| **CPU em call** *(10 amostras)* | **0,63%** | 0,59% | **< 1% ambos** |

## O que o Cafofo faz

### Voz e áudio pensados pra quem joga
- **3 modos de supressão de ruído:**
  - *Neural Rust* (`nnnoiseless` / RNNoise rodando nativo em Rust com menos de 1% de CPU) — ótimo pra headset;
  - *WebRTC + cancelamento de eco* — pra quem joga usando caixa de som;
  - *Bruto 48 kHz* — pra quem já trata o áudio fora (interface dedicada, NVIDIA Broadcast, etc.).
- **Ajustes ao vivo:** noise gate suave, ganho de entrada (50% a 200%), teste de microfone com retorno local, seletor de saída de áudio e **Push-to-Talk global** (fica parado em `Condvar` consumindo 0% de CPU quando não está em uso).

### Transmissão de tela sem eco da call
- **Palco 16:9 até 1440p60:** presets de `720p30` a `1440p60` com encode H.264 na GPU e `dynacast` (pausa o envio de vídeo quando ninguém está assistindo).
- **Áudio isolado por processo no Windows (WASAPI):** você escolhe transmitir **só o som do jogo** ou **o áudio do Windows excluindo as vozes do Cafofo** — acabou o pessoal ouvindo a própria voz de volta na stream. E dá pra trocar a fonte de áudio ao vivo sem derrubar o vídeo.
- **Mixagem individual:** volume separado por pessoa e por transmissão (0% a 200%), tocando direto no `<audio>` nativo até 100% pra poupar CPU.

### Bot de música sincronizado
- Busca por nome ou link do YouTube com fila compartilhada na sala de voz, relógio sincronizado com o servidor e cache em disco pra faixa começar junto do `0:00` — com **limpeza automática em background por LRU, limite de espaço (512 MB / 20 faixas) e TTL de 24h** (incluindo arquivos `.part` órfãos), pra não encher o disco em VPS enxutas.
- **Volume com curva logarítmica (0% a 100%):** calibrado pra deixar a música bem baixinha de fundo sem abafar os passos do jogo nem a voz da galera, além de um clique no ícone de som pra silenciar o bot só pra você.

### Leve de verdade (e transparente no consumo)
- **Binário enxuto:** instalador Windows de ~5,3 MB (NSIS assinado), instalação ativa de 19,2 MB (40,6 MB contando dados/cache).
- **Consumo real (Rust + WebView2):** o processo nativo em Rust (janela, bandeja, Game Detector, Push-to-Talk, RNNoise e captura WASAPI) fica em **~4,3 MB** durante a call. A interface reutiliza o **WebView2 do próprio Windows** em vez de embarcar um Chromium inteiro como clientes Electron — fechando a conta completa em **~192 MB fora de call** e **~255 MB em call com música tocando**.
- **Economia automática:** ao dar Alt+Tab pro jogo, a prévia local da sua transmissão pausa sozinha (com botão manual pra reabrir quando quiser); minimizado na bandeja, o app pausa a decodificação de vídeos remotos e dispara o trim de memória do Windows (`SetProcessWorkingSetSize`).
- **Modo PC Fraco:** um toggle nas configurações desliga efeitos de blur, temas animados e transições contínuas na hora.

### Chat, perfil e extras
- **Servidores e DMs:** convites, canais de texto em tempo real, cargos, mensagens diretas e chamadas 1:1 (com aviso de ocupado).
- **Perfil com a sua cara:** avatar e banner recortáveis, temas de cartão, molduras, stickers e som de entrada de até 3 segundos quando você entra na sala.
- **Game Detector (Windows):** reconhece automaticamente o jogo aberto no PC (e aceita jogos customizados) pra exibir no seu status.
- **Nativo no desktop:** janela sem borda padrão do Windows, bandeja sem derrubar a call, iniciar com o sistema e auto-update assinado via Cloudflare R2.

## Arquitetura

```mermaid
flowchart TB
  subgraph Client["Cliente"]
    Desktop["Cafofo Desktop (Tauri v2 + Rust + WebView2)"]
    Web["Cafofo Web (Cloudflare Pages)"]
  end

  subgraph VPS["VPS Linux (Docker Compose)"]
    Caddy["Caddy (HTTPS / WSS automático)"]
    Server["cafofo-server (Axum: sinalização, tokens e música)"]
    Pot["bgutil-pot (Sidecar PO-Token loopback)"]
    LiveKit["LiveKit SFU (WebRTC UDP 50000-60000 + TURN)"]

    Caddy -->|":3001"| Server
    Caddy -->|":7880"| LiveKit
    Server -->|"127.0.0.1:4416"| Pot
  end

  subgraph Managed["Serviços Gerenciados"]
    Supabase["Supabase (Auth, Postgres + RLS, Realtime, Storage)"]
    R2["Cloudflare R2 (latest.json + instalador assinado)"]
  end

  Desktop & Web -->|"WSS / HTTPS"| Caddy
  Desktop & Web <-->|"Áudio e Vídeo WebRTC"| LiveKit
  Desktop & Web <-->|"Chat, Presença e Perfis"| Supabase
  Server -->|"Validação JWT"| Supabase
  Desktop -.->|"Auto-Update"| R2
```

No Windows, o áudio capturado pelo Rust (`cpal` + RNNoise / WASAPI) vai pro frontend por uma **ponte WebSocket binária em loopback** (`127.0.0.1`, autenticada por token CSPRNG de 256 bits) direto pra um Web Worker + `AudioWorklet`, sem travar a thread principal do React.

## Como o projeto está organizado

```text
apps/
  desktop/     Frontend React + Vite e shell nativo Tauri v2 (ponte local de áudio em Rust)
  landing/     Página de download conectada ao latest.json no Cloudflare R2
  server/      Servidor Axum (sinalização WebSocket, tokens LiveKit e bot de música)
crates/
  audio-engine/     Microfone neural (RNNoise), captura isolada WASAPI e Push-to-Talk em Rust
  game-detector/    Detecção leve de jogos/processos no Windows
  protocol/         Contratos compartilhados Rust <-> TypeScript (ts-rs)
  screen-capture/   Listagem de janelas e extração de ícones no Windows
packages/
  core-logic/  Stores Zustand, cliente Supabase e cliente de sinalização
infra/
  oci/         Stack Docker Compose de produção (LiveKit + cafofo-server + PO-Token + Caddy)
supabase/
  migrations/  Schema Postgres, políticas RLS e buckets de storage
scripts/       Scripts PowerShell de setup, dev, migrations, deploy e release
```

### Stack principal

- **Desktop & Web:** Tauri v2, React 19, TypeScript, Tailwind CSS, Zustand, Radix UI
- **Voz, Áudio & Vídeo:** LiveKit (WebRTC SFU), captura nativa em Rust (`cpal`, `nnnoiseless`, WASAPI) e servidor de sinalização em Rust (Axum)
- **Dados & Auth:** Supabase (Postgres, Auth, Realtime, Storage)
- **Infraestrutura:** VPS Linux em São Paulo via Docker Compose (`LiveKit` + `cafofo-server` + `bgutil` PO-Token + `Caddy`), Cloudflare Pages para web/landing e Cloudflare R2 para os releases assinados

## Rodando na sua máquina (Windows)

Você vai precisar de:

- **Node.js LTS** com Corepack (`pnpm@9.15.0`)
- **Rust** ([rustup](https://rustup.rs/)) + **Visual Studio Build Tools** (*Desktop development with C++*, necessário pro Tauri)
- **`yt-dlp`** no PATH *(opcional — só precisa se for testar o Bot de Música localmente)*
- Um projeto no **Supabase**

### Passo a passo

1. Copie os arquivos de exemplo de variáveis de ambiente e preencha com as chaves do seu Supabase:

```powershell
cp .env.example .env
cp apps/desktop/.env.example apps/desktop/.env
```

2. Instale as dependências e baixe o binário local do LiveKit (usado em desenvolvimento):

```powershell
corepack enable
corepack pnpm install
powershell -ExecutionPolicy Bypass -File scripts/setup-livekit.ps1
```

*(Se o seu projeto Supabase ainda estiver vazio, aplique as migrações com `corepack pnpm setup:supabase` e `corepack pnpm db:push`.)*

3. Suba tudo de uma vez na ordem certa (**LiveKit `:7880`** → **`cafofo-server :3001`** → **Cafofo Desktop**):

```powershell
corepack pnpm dev:all
```

Se quiser rodar apenas no navegador sem abrir a janela desktop:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/dev-all.ps1 -WebOnly
```

## Testes, build e release

```powershell
# Checagem de tipos (desktop, landing e core-logic)
corepack pnpm -r typecheck

# Testes Rust (workspace completo + app desktop)
cargo test --locked --workspace
cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml

# Compilar instalador Windows assinado (.exe + .sig)
corepack pnpm build:exe

# Atualizar versão, compilar, assinar e publicar no Cloudflare R2 (auto-updater)
corepack pnpm release
```

## Subindo seu próprio servidor (VPS Linux)

Se quiser hospedar sua própria instância de voz + Bot de Música em qualquer VPS Linux (`x86_64` ou `arm64`, 2 GB de RAM já dão conta), toda a stack de produção está pronta em [`infra/oci/`](infra/oci/README.md) com `LiveKit`, `cafofo-server`, `bgutil-pot` e `Caddy` HTTPS automático.

O cache de áudio em disco pode ser ajustado pelas variáveis opcionais `CAFOFO_MUSIC_CACHE_MAX_MB` (padrão `512`), `CAFOFO_MUSIC_CACHE_MAX_FILES` (`20`) e `CAFOFO_MUSIC_CACHE_TTL_HOURS` (`24`).

Depois de configurar o `.env` na VPS (veja [`infra/oci/.env.example`](infra/oci/.env.example)), o deploy roda em um comando:

```powershell
corepack pnpm deploy:oci -- -ServerHost usuario@SEU_IP_VPS -SshKeyPath "$env:USERPROFILE\.ssh\sua_chave" -SyncWebApp
```

> Os arquivos `.env`, `.env.production` e a chave privada do auto-updater (`%USERPROFILE%\.tauri\cafofo.key`) ficam sempre fora do Git. Use `.env.production.example` como referência.

## Contribuindo

Achou algum bug, teve alguma ideia legal ou quer mexer em alguma coisa? Fica à vontade pra abrir uma issue ou mandar um PR.

## Licença

Distribuído sob a licença [MIT](LICENSE).
