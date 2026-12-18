FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS shell
WORKDIR /src/web/plug-shell
COPY web/plug-shell/package*.json ./
RUN npm ci
COPY web/plug-shell/ ./
RUN npm run build

FROM rust:1.95.0-bookworm@sha256:6258907abe69656e41cd992e0b705cdcfabcbbe3db374f92ed2d47121282d4a1 AS binaries
WORKDIR /src
RUN apt-get update && apt-get install -y --no-install-recommends cmake && rm -rf /var/lib/apt/lists/*
COPY Cargo.toml Cargo.lock ./
COPY crates/ crates/
COPY ontologies/ ontologies/
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    RUSTFLAGS="-D warnings" cargo build --jobs 8 --release --locked -p plugd -p plug-cli && \
    install -Dt /out target/release/plugd target/release/plug

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && \
    rm -rf /var/lib/apt/lists/* && \
    useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin plug && \
    install -d -o plug -g plug /app/data
WORKDIR /app
COPY --from=binaries /out/ /usr/local/bin/
COPY --from=shell /src/web/plug-shell/dist/ web/dist/
COPY ontologies/ ontologies/
ENV PLUG_LISTEN=0.0.0.0:7789 PLUG_WEB_DIR=/app/web/dist PLUG_SQLITE=/app/data/plug.db
USER 10001
EXPOSE 7789
ENTRYPOINT ["/usr/local/bin/plugd"]
