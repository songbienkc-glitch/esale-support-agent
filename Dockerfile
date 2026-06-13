FROM node:20-slim

WORKDIR /app

# Cài dependencies trước (cache layer)
COPY package*.json ./
RUN npm install --omit=dev

# Copy source code và tài liệu
COPY server.js .
COPY esale-agent.js .
COPY esale-mcp-server.js .
COPY HuongDan.docx .

# Không copy config.json (API key inject qua env)
# Không copy .env (inject bởi AgentBase runtime)

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "require('http').get('http://localhost:8080/health', r => process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "server.js"]
