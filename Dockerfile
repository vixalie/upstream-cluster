# Upstream Cluster — Docker image
# Build: docker build -t upstream-cluster .
# Run:   docker run -p 8000:8000 -e ADMIN_TOKEN=xxx -v data:/data upstream-cluster
FROM oven/bun:1.3 AS build

WORKDIR /app

# 仅拷贝依赖配置文件以利用缓存层
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

# 拷贝源代码
COPY index.ts ./
COPY src/ ./src/
COPY tsconfig.json ./

FROM oven/bun:1.3

ARG VERSION=""
ARG REVISION=""

LABEL org.opencontainers.image.source="https://github.com/vixalie/upstream-cluster"
LABEL org.opencontainers.image.title="upstream-cluster"
LABEL org.opencontainers.image.description="LLM upstream proxy with health checking and load balancing"
LABEL org.opencontainers.image.licenses="Apache-2.0"
LABEL org.opencontainers.image.version="${VERSION}"
LABEL org.opencontainers.image.revision="${REVISION}"

WORKDIR /app

# 从 build 阶段复制已安装的依赖和源码
COPY --from=build /app /app

ENV PORT=8000
ENV HOST_PORT=8000
ENV DB_PATH=/data/upstream.db
ENV HEALTH_CHECK_INTERVAL=15000
ENV HEALTH_CHECK_TIMEOUT=5000
ENV RECOVERY_THRESHOLD=3
ENV STARTUP_CHECK_TIMEOUT=0

EXPOSE $PORT

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "fetch('http://localhost:'+(process.env.PORT||'8000')+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

# 数据卷：持久化 SQLite 数据库
VOLUME ["/data"]

CMD ["bun", "run", "index.ts"]
