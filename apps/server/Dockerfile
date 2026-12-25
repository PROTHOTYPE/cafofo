# syntax=docker/dockerfile:1

FROM rust:slim-bookworm AS builder

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential pkg-config \
    && rm -rf /var/lib/apt/lists/*

# Copia manifests do workspace + lockfile + crates necessários para resolver o workspace Cargo
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY apps/server ./apps/server

# Compila exclusivamente o binário do servidor de sinalização Axum em release
RUN cargo build --release --locked -p cafofo-server

# Runtime mínimo Debian Bookworm multi-arquitetura (amd64 + arm64 / Oracle Cloud Ampere)
# com ca-certificates + ffmpeg + deno + yt-dlp + plugin bgutil PO-Token (Bot de Música blindado)
FROM debian:bookworm-slim AS runtime

ARG TARGETARCH

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg python3 python3-pip unzip \
    && pip3 install --break-system-packages --no-cache-dir --upgrade "yt-dlp[default]" bgutil-ytdlp-pot-provider \
    && case "${TARGETARCH}" in \
        arm64) DENO_ARCH="aarch64-unknown-linux-gnu" ;; \
        amd64|"") DENO_ARCH="x86_64-unknown-linux-gnu" ;; \
        *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
       esac \
    && curl -fsSL "https://github.com/denoland/deno/releases/latest/download/deno-${DENO_ARCH}.zip" -o /tmp/deno.zip \
    && unzip -q /tmp/deno.zip -d /usr/local/bin \
    && chmod a+rx /usr/local/bin/deno \
    && rm -f /tmp/deno.zip \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --create-home --uid 10001 cafofo \
    && mkdir -p /etc/cafofo \
    && chown cafofo:cafofo /etc/cafofo

COPY --from=builder /app/target/release/cafofo-server /usr/local/bin/cafofo-server

ENV CAFOFO_HOST=0.0.0.0
ENV CAFOFO_PORT=3001
ENV YTDLP_JS_RUNTIMES=deno
ENV RUST_LOG=cafofo_server=info,tower_http=info

USER cafofo
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${CAFOFO_PORT}/health" || exit 1

ENTRYPOINT ["/usr/local/bin/cafofo-server"]
