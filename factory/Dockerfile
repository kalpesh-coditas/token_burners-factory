FROM node:22-bookworm-slim AS node

FROM elixir:1.19-otp-28
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

# Node toolchain for the app, the coding agent, and a real browser for UI checks.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN apt-get update \
 && apt-get install -y --no-install-recommends git curl ca-certificates \
 && npm install -g pnpm@10 @openai/codex@0.177.3 playwright@1.66.0 \
 && playwright install --with-deps chromium \
 && chmod -R a+rwX /ms-playwright

COPY elixir /opt/token_burners
WORKDIR /opt/token_burners
RUN mix local.hex --force && mix local.rebar --force && mix setup && mix build

RUN useradd -m factory && mkdir -p /data/log /data/workspaces && chown -R factory /data
COPY factory/WORKFLOW.md /etc/factory/WORKFLOW.md
COPY factory/codex.toml /home/factory/.codex/config.toml
COPY factory/entrypoint.sh /usr/local/bin/factory-entrypoint
COPY factory/ci-wait /usr/local/bin/ci-wait
RUN chown -R factory /home/factory/.codex && chmod +x /usr/local/bin/factory-entrypoint /usr/local/bin/ci-wait
USER factory
ENTRYPOINT ["factory-entrypoint"]
