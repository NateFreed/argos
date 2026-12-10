# Argos in a container. Simple by design: the hub, its dependencies, git (Builder) and, optionally,
# Claude Code. See compose.yaml for the volumes and networking.
#
#   docker compose build                       # add --build-arg INSTALL_CLAUDE=1 for Claude Code
#   docker compose run --rm argos claude       # once, to sign in to Claude Code (its login is kept in a volume)
#   docker compose up -d
#
# Builder's self-update needs a git checkout of the repo, so it stays off in the image; run from a
# checkout (install.sh) to use it.
FROM oven/bun:1-debian

ARG INSTALL_CLAUDE=0
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY . .

# The image's own user (uid 1000), never root.
RUN mkdir -p /home/bun/.config/argos /home/bun/.local/share/argos /home/bun/.claude \
 && chown -R bun:bun /home/bun
USER bun
# Claude Code keeps everything (login included) in one folder, a volume in compose.yaml.
ENV HOME=/home/bun PATH=/home/bun/.local/bin:$PATH CLAUDE_CONFIG_DIR=/home/bun/.claude
RUN if [ "$INSTALL_CLAUDE" = "1" ]; then curl -fsSL https://claude.ai/install.sh | bash; fi

CMD ["bun", "src/server.ts"]
