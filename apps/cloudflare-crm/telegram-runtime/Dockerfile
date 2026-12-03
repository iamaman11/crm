FROM rust:1.100.0-bookworm AS build
WORKDIR /workspace
COPY telegram-mtproto-proof/Cargo.toml telegram-mtproto-proof/Cargo.lock telegram-mtproto-proof/
COPY telegram-mtproto-proof/src telegram-mtproto-proof/src
WORKDIR /workspace/telegram-mtproto-proof
RUN cargo build --locked --release --no-default-features --features container --bin crm-telegram-container

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install --no-install-recommends -y ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /workspace/telegram-mtproto-proof/target/release/crm-telegram-container /usr/local/bin/crm-telegram-container
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/crm-telegram-container"]
