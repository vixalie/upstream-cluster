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
COPY scripts/ ./scripts/
COPY tsconfig.json ./

FROM oven/bun:1.3

WORKDIR /app

# 从 build 阶段复制已安装的依赖和源码
COPY --from=build /app /app

ENV PORT=8000
ENV DB_PATH=/data/upstream.db
ENV HEALTH_CHECK_INTERVAL=15000
ENV HEALTH_CHECK_TIMEOUT=5000
ENV RECOVERY_THRESHOLD=3
ENV STARTUP_CHECK_TIMEOUT=0

EXPOSE 8000

# 数据卷：持久化 SQLite 数据库
VOLUME ["/data"]

CMD ["bun", "run", "index.ts"]
